/* eslint-disable no-undef */
/**
 * ServiceNow: link a logged call to the contact's Customer Service (CSM) case.
 *   - One open case -> that case.
 *   - Several open cases -> the agent's case, else the most recently updated.
 *   - No open case -> a case closed in the last N days.
 *   - Nothing (or no CSM) -> the call stays on the contact, exactly as before.
 * Only for companies with companies.caseLinking = true (added by an automatic migration).
 */
const nock = require('nock');
const moment = require('moment');

const SN = 'https://snow.test.service-now.com';
const NOW = moment.utc('2026-11-12 12:00:00', 'YYYY-MM-DD HH:mm:ss');

function snCase(overrides) {
    return {
        sys_id: 'case-x',
        number: 'CS0000000',
        contact: 'contact-1',
        active: 'true',
        assigned_to: '',
        sys_updated_on: '2026-11-10 10:00:00',
        closed_at: '',
        resolved_at: '',
        ...overrides
    };
}

describe('selectCaseForCall', () => {
    const { selectCaseForCall } = require('../../src/connectors/servicenow-core/caseLink');
    const base = { contactId: 'contact-1', agentId: 'agent-1', now: NOW, closedWithinDays: 3 };

    test('picks the only open case', () => {
        const cases = [snCase({ sys_id: 'c1', number: 'CS1' }), snCase({ sys_id: 'c2', active: 'false', closed_at: '2026-11-11 09:00:00' })];
        expect(selectCaseForCall({ ...base, cases })).toEqual({ caseRecord: cases[0], reason: 'only_open_case' });
    });

    test('prefers the open case assigned to the agent', () => {
        const cases = [
            snCase({ sys_id: 'c1', sys_updated_on: '2026-11-11 10:00:00' }),
            snCase({ sys_id: 'c2', assigned_to: 'agent-1', sys_updated_on: '2026-11-09 10:00:00' })
        ];
        const result = selectCaseForCall({ ...base, cases });
        expect(result.caseRecord.sys_id).toBe('c2');
        expect(result.reason).toBe('assigned_to_agent');
    });

    test('otherwise uses the most recently updated open case', () => {
        const cases = [
            snCase({ sys_id: 'older', sys_updated_on: '2026-11-01 10:00:00' }),
            snCase({ sys_id: 'newer', sys_updated_on: '2026-11-11 10:00:00' })
        ];
        const result = selectCaseForCall({ ...base, cases });
        expect(result.caseRecord.sys_id).toBe('newer');
        expect(result.reason).toBe('most_recently_updated');
    });

    test('skips the agent rule when the handling agent is unknown', () => {
        const cases = [
            snCase({ sys_id: 'admins-case', assigned_to: 'agent-1', sys_updated_on: '2026-11-01 10:00:00' }),
            snCase({ sys_id: 'newer', sys_updated_on: '2026-11-11 10:00:00' })
        ];
        const result = selectCaseForCall({ ...base, agentId: null, cases });
        expect(result.caseRecord.sys_id).toBe('newer');
        expect(result.reason).toBe('most_recently_updated');
    });

    test('with no open case, uses a case closed within the window', () => {
        const cases = [
            snCase({ sys_id: 'old', active: 'false', closed_at: '2026-11-01 10:00:00' }),
            snCase({ sys_id: 'recent', active: 'false', closed_at: '', resolved_at: '2026-11-10 10:00:00' })
        ];
        const result = selectCaseForCall({ ...base, cases });
        expect(result.caseRecord.sys_id).toBe('recent');
        expect(result.reason).toBe('recently_closed');
    });

    test('closed-days cutoff: a case closed just outside the window is not used', () => {
        const justInside = snCase({ sys_id: 'in', active: 'false', closed_at: '2026-11-09 12:00:00' });
        const justOutside = snCase({ sys_id: 'out', active: 'false', closed_at: '2026-11-09 11:59:59' });
        expect(selectCaseForCall({ ...base, cases: [justInside] }).caseRecord.sys_id).toBe('in');
        expect(selectCaseForCall({ ...base, cases: [justOutside] })).toBeNull();
    });

    test('returns null when only old closed cases exist', () => {
        const cases = [snCase({ active: 'false', closed_at: '2026-10-01 10:00:00' })];
        expect(selectCaseForCall({ ...base, cases })).toBeNull();
    });

    test('ignores cases that belong to another contact', () => {
        const cases = [snCase({ contact: 'someone-else' })];
        expect(selectCaseForCall({ ...base, cases })).toBeNull();
    });
});

describe('linkCallToCase', () => {
    const axios = require('axios');
    const caseLink = require('../../src/connectors/servicenow-core/caseLink');
    const client = axios.create();
    const callLog = { direction: 'Inbound', duration: 42, result: 'Completed', startTime: '2026-11-12T10:00:00Z', recording: { link: 'https://rec.test/1' } };
    const args = { enabled: true, client, hostname: 'snow.test.service-now.com', authHeader: 'Bearer t', interactionSysId: 'int-1', interactionNumber: 'IMS0001', contactId: 'contact-1', agentId: 'agent-1', agentName: 'Harsha Lodhi', callLog };
    const openCase = () => snCase({ sys_id: 'c1', number: 'CS0001234', sys_updated_on: moment.utc().format('YYYY-MM-DD HH:mm:ss') });

    afterEach(() => nock.cleanAll());

    test('links the interaction and adds a work note on the case', async () => {
        let linkBody = null;
        let noteBody = null;
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [openCase()] });
        nock(SN).post('/api/now/table/interaction_related_record', body => { linkBody = body; return true; })
            .reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1', body => { noteBody = body; return true; })
            .reply(200, { result: { sys_id: 'c1' } });

        const result = await caseLink.linkCallToCase(args);

        expect(result).toEqual({ caseSysId: 'c1', caseNumber: 'CS0001234', reason: 'only_open_case' });
        expect(linkBody).toEqual({ interaction: 'int-1', document_table: 'sn_customerservice_case', document_id: 'c1' });
        expect(noteBody.work_notes).toContain('Interaction: IMS0001');
        expect(noteBody.work_notes).toContain('Direction: Inbound');
        expect(noteBody.work_notes).toContain('Agent: Harsha Lodhi');
        expect(noteBody.work_notes).toContain('Recording: https://rec.test/1');
        expect(noteBody.work_notes).toContain('only open case');
    });

    test('leaves the recording out of the case note when the user turned recordings off', async () => {
        let noteBody = null;
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [openCase()] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1', body => { noteBody = body; return true; })
            .reply(200, { result: { sys_id: 'c1' } });

        await caseLink.linkCallToCase({ ...args, includeRecording: false });

        expect(noteBody.work_notes).not.toContain('Recording:');
    });

    test('uses the assigned ServiceNow user as the agent when the call has no agent name', async () => {
        let noteBody = null;
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [openCase()] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).get('/api/now/table/sys_user/agent-1').query(true).reply(200, { result: { name: 'System Administrator' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1', body => { noteBody = body; return true; })
            .reply(200, { result: { sys_id: 'c1' } });

        await caseLink.linkCallToCase({ ...args, agentName: '' });

        expect(noteBody.work_notes).toContain('Agent: System Administrator');
    });

    test('does nothing when the company has case linking off', async () => {
        const scope = nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [openCase()] });

        await expect(caseLink.linkCallToCase({ ...args, enabled: false })).resolves.toBeNull();
        expect(scope.isDone()).toBe(false);
    });

    test('reading cases fails (e.g. no CSM): returns null and does not throw', async () => {
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true)
            .reply(400, { error: { message: 'Invalid table sn_customerservice_case' } });

        await expect(caseLink.linkCallToCase(args)).resolves.toBeNull();
    });

    test('linking fails: returns null and adds no work note', async () => {
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [openCase()] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(403, { error: { message: 'no access' } });
        const note = nock(SN).patch('/api/now/table/sn_customerservice_case/c1').reply(200, { result: { sys_id: 'c1' } });

        await expect(caseLink.linkCallToCase(args)).resolves.toBeNull();
        expect(note.isDone()).toBe(false);
    });

    test('work note fails: the link still counts and nothing throws', async () => {
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [openCase()] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1').reply(403, { error: { message: 'no access' } });

        await expect(caseLink.linkCallToCase(args)).resolves.toEqual({ caseSysId: 'c1', caseNumber: 'CS0001234', reason: 'only_open_case' });
    });

    test('does nothing when the contact has no matching case', async () => {
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [] });

        await expect(caseLink.linkCallToCase(args)).resolves.toBeNull();
    });

    // RCI-85: ServiceNow answers 200 on a closed (read-only) case but drops the work note.
    test('closed case that ignores the note: the note and reason go on the interaction', async () => {
        const closedCase = snCase({ sys_id: 'c6', number: 'CS0001006', active: 'false', sys_mod_count: '7', closed_at: moment.utc().format('YYYY-MM-DD HH:mm:ss') });
        let interactionNote = null;
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [closedCase] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c6').reply(200, { result: { sys_id: 'c6', sys_mod_count: '7' } });
        nock(SN).patch('/api/now/table/interaction/int-1', body => { interactionNote = body; return true; }).reply(200, { result: { sys_id: 'int-1' } });

        const result = await caseLink.linkCallToCase(args);

        expect(result).toEqual({ caseSysId: 'c6', caseNumber: 'CS0001006', reason: 'recently_closed' });
        expect(interactionNote.work_notes).toMatch(/^RingCentral call linked to case CS0001006/);
        expect(interactionNote.work_notes).toContain('closed or resolved in the last 3 day(s)');
        expect(interactionNote.work_notes).toContain('does not allow notes on CS0001006');
        expect(caseLink.isCaseLinkNote(interactionNote.work_notes)).toBe(true);
    });

    test('note saved on the case (mod count went up): nothing is added to the interaction', async () => {
        const interactionNote = nock(SN).patch('/api/now/table/interaction/int-1').reply(200, { result: { sys_id: 'int-1' } });
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [{ ...openCase(), sys_mod_count: '3' }] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1').reply(200, { result: { sys_id: 'c1', sys_mod_count: '4' } });

        await caseLink.linkCallToCase(args);

        expect(interactionNote.isDone()).toBe(false);
    });

    test('case note fails outright: the note goes on the interaction', async () => {
        const interactionNote = nock(SN).patch('/api/now/table/interaction/int-1').reply(200, { result: { sys_id: 'int-1' } });
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [openCase()] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1').reply(403, { error: { message: 'no access' } });

        await caseLink.linkCallToCase(args);

        expect(interactionNote.isDone()).toBe(true);
    });

    // RCI-87: RingCentral sent the recording file but no link; the file was attached to the interaction.
    test('no recording link but the file was attached: the case note points to the interaction', async () => {
        let noteBody = null;
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [openCase()] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1', body => { noteBody = body; return true; }).reply(200, { result: { sys_id: 'c1' } });

        await caseLink.linkCallToCase({ ...args, callLog: { ...callLog, recording: { downloadUrl: 'https://media.test/1' } }, recordingAttached: true });

        expect(noteBody.work_notes).toContain('Recording: attached to interaction IMS0001');
    });

    test('no recording link and nothing attached: no recording line', async () => {
        let noteBody = null;
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [openCase()] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1', body => { noteBody = body; return true; }).reply(200, { result: { sys_id: 'c1' } });

        await caseLink.linkCallToCase({ ...args, callLog: { ...callLog, recording: undefined } });

        expect(noteBody.work_notes).not.toContain('Recording:');
    });
});

describe('addRecordingToLinkedCases', () => {
    const axios = require('axios');
    const caseLink = require('../../src/connectors/servicenow-core/caseLink');
    const client = axios.create();
    const args = { enabled: true, client, hostname: 'snow.test.service-now.com', authHeader: 'Bearer t', interactionSysId: 'int-1', interactionNumber: 'IMS0001', recordingLink: 'https://rec.test/1' };

    afterEach(() => nock.cleanAll());

    test('adds the recording to the linked case', async () => {
        let noteBody = null;
        nock(SN).get('/api/now/table/interaction_related_record').query(true)
            .reply(200, { result: [{ interaction: 'int-1', document_table: 'sn_customerservice_case', document_id: 'c1' }] });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1', body => { noteBody = body; return true; })
            .reply(200, { result: { sys_id: 'c1' } });

        await expect(caseLink.addRecordingToLinkedCases(args)).resolves.toEqual(['c1']);
        expect(noteBody.work_notes).toContain('Recording: https://rec.test/1');
        expect(noteBody.work_notes).toContain('Interaction: IMS0001');
    });

    test('does nothing when the company has case linking off', async () => {
        const scope = nock(SN).get('/api/now/table/interaction_related_record').query(true).reply(200, { result: [] });

        await expect(caseLink.addRecordingToLinkedCases({ ...args, enabled: false })).resolves.toEqual([]);
        expect(scope.isDone()).toBe(false);
    });

    test('ignores links that are not to this interaction or not to a case', async () => {
        const scope = nock(SN).get('/api/now/table/interaction_related_record').query(true)
            .reply(200, { result: [
                { interaction: 'other', document_table: 'sn_customerservice_case', document_id: 'c9' },
                { interaction: 'int-1', document_table: 'incident', document_id: 'inc1' }
            ] });

        await expect(caseLink.addRecordingToLinkedCases(args)).resolves.toEqual([]);
        expect(scope.isDone()).toBe(true);
    });

    test('does nothing (and does not throw) when the links cannot be read', async () => {
        nock(SN).get('/api/now/table/interaction_related_record').query(true).reply(403, { error: { message: 'no access' } });

        await expect(caseLink.addRecordingToLinkedCases(args)).resolves.toEqual([]);
    });
});

describe('ServiceNow migrations', () => {
    let migrations;

    function fakeSequelize({ columns = {}, describeError = null } = {}) {
        const queryInterface = {
            describeTable: jest.fn(async () => { if (describeError) throw describeError; return columns; }),
            addColumn: jest.fn().mockResolvedValue(undefined)
        };
        return { sequelize: { getQueryInterface: () => queryInterface }, queryInterface };
    }

    beforeEach(() => {
        jest.resetModules();
        migrations = require('../../src/connectors/servicenow-models/migrations');
    });

    test('adds companies.caseLinking (boolean, off by default) when it is missing', async () => {
        const { sequelize, queryInterface } = fakeSequelize({ columns: { id: {}, contactTable: {} } });

        await expect(migrations.runMigrations(sequelize)).resolves.toBe(true);

        expect(queryInterface.addColumn).toHaveBeenCalledWith('companies', 'caseLinking', expect.objectContaining({ allowNull: false, defaultValue: false }));
    });

    test('does nothing when the column already exists', async () => {
        const { sequelize, queryInterface } = fakeSequelize({ columns: { id: {}, caseLinking: {} } });

        await expect(migrations.runMigrations(sequelize)).resolves.toBe(true);

        expect(queryInterface.addColumn).not.toHaveBeenCalled();
    });

    test('runs only once per process', async () => {
        const { sequelize, queryInterface } = fakeSequelize({ columns: {} });

        await migrations.runMigrations(sequelize);
        await migrations.runMigrations(sequelize);

        expect(queryInterface.describeTable).toHaveBeenCalledTimes(1);
    });

    test('a failure is reported (not thrown) and retried on the next call', async () => {
        const failing = fakeSequelize({ describeError: new Error('db down') });
        await expect(migrations.runMigrations(failing.sequelize)).resolves.toBe(false);

        const working = fakeSequelize({ columns: {} });
        await expect(migrations.runMigrations(working.sequelize)).resolves.toBe(true);
        expect(working.queryInterface.addColumn).toHaveBeenCalledTimes(1);
    });

    test('does nothing without a database', async () => {
        await expect(migrations.runMigrations(null)).resolves.toBe(false);
    });
});

describe('isCaseLinkingEnabledForCompany', () => {
    let companySettings;
    let runMigrations;

    beforeEach(() => {
        jest.resetModules();
        runMigrations = jest.fn().mockResolvedValue(true);
        jest.doMock('../../src/connectors/servicenow-models/migrations', () => ({ runMigrations }));
        companySettings = require('../../src/connectors/servicenow-core/companySettings');
    });

    afterEach(() => jest.dontMock('../../src/connectors/servicenow-models/migrations'));

    test('true only when the company row has caseLinking = true', async () => {
        const sequelize = { query: jest.fn().mockResolvedValue([{ caseLinking: true }]) };

        await expect(companySettings.isCaseLinkingEnabledForCompany({ sequelize, companyId: 7 })).resolves.toBe(true);
        expect(sequelize.query).toHaveBeenCalledWith(expect.stringContaining('"caseLinking"'), expect.objectContaining({ replacements: { companyId: 7 } }));
    });

    test('false when the company has it off (the default)', async () => {
        const sequelize = { query: jest.fn().mockResolvedValue([{ caseLinking: false }]) };

        await expect(companySettings.isCaseLinkingEnabledForCompany({ sequelize, companyId: 7 })).resolves.toBe(false);
    });

    test('false without a company or database', async () => {
        await expect(companySettings.isCaseLinkingEnabledForCompany({ sequelize: { query: jest.fn() }, companyId: undefined })).resolves.toBe(false);
        await expect(companySettings.isCaseLinkingEnabledForCompany({ sequelize: null, companyId: 7 })).resolves.toBe(false);
    });

    test('false (not thrown) when the migration or the query fails', async () => {
        runMigrations.mockResolvedValueOnce(false);
        const sequelize = { query: jest.fn().mockResolvedValue([{ caseLinking: true }]) };
        await expect(companySettings.isCaseLinkingEnabledForCompany({ sequelize, companyId: 7 })).resolves.toBe(false);

        const broken = { query: jest.fn().mockRejectedValue(new Error('column does not exist')) };
        await expect(companySettings.isCaseLinkingEnabledForCompany({ sequelize: broken, companyId: 7 })).resolves.toBe(false);
    });
});

// Shared mocks for the connector-level tests. caseLinkingOn controls the company switch.
function mockConnector({ caseLinkingOn = true, sequelize = {}, userMappings = null } = {}) {
    jest.resetModules();
    jest.doMock('@app-connect/core/models/adminConfigModel', () => ({ AdminConfigModel: { findByPk: jest.fn().mockResolvedValue(userMappings ? { userMappings } : null) } }));
    jest.doMock('../../src/connectors/shared/license', () => ({
        validateLicenseOrFail: jest.fn().mockResolvedValue(null),
        getLicenseStatus: jest.fn().mockResolvedValue({ isLicenseValid: true })
    }));
    jest.doMock('../../src/connectors/shared/analytics', () => ({ trackAnalytics: jest.fn() }));
    jest.doMock('../../src/connectors/servicenow-models/sequelize', () => ({ sequelize }));
    jest.doMock('../../src/connectors/servicenow-models/init-models', () => {
        const company = { id: 7, userDetailsPath: 'now/table/sys_user/me', contactTable: 'contact', status: true };
        const initModels = () => ({ companies: { findOne: jest.fn().mockResolvedValue(company) } });
        initModels.initModels = initModels;
        return initModels;
    });
    const isCaseLinkingEnabledForCompany = jest.fn().mockResolvedValue(caseLinkingOn);
    jest.doMock('../../src/connectors/servicenow-core/companySettings', () => ({ isCaseLinkingEnabledForCompany }));
    const { UserModel } = require('@app-connect/core/models/userModel');
    jest.spyOn(UserModel, 'findOne').mockResolvedValue({ id: 'u1', hostname: 'snow.test.service-now.com' });
    return { servicenow: require('../../src/connectors/servicenow'), isCaseLinkingEnabledForCompany };
}

function unmockConnector() {
    nock.cleanAll();
    for (const path of [
        '@app-connect/core/models/adminConfigModel',
        '../../src/connectors/shared/license',
        '../../src/connectors/shared/analytics',
        '../../src/connectors/servicenow-models/sequelize',
        '../../src/connectors/servicenow-models/init-models',
        '../../src/connectors/servicenow-core/companySettings'
    ]) jest.dontMock(path);
}

describe('ServiceNow updateCallLog adds a late recording to the case', () => {
    const user = { id: 'u1', rcAccountId: 'rc-1', dataValues: { id: 'u1', hostname: 'snow.test.service-now.com' }, userSettings: {} };
    const existingCallLog = { thirdPartyLogId: 'int-1', sessionId: 'sess-1', direction: 'Outbound' };

    function mockInteraction() {
        nock(SN).get('/api/now/table/interaction/int-1').reply(200, { result: { sys_id: 'int-1', number: 'IMS0001', short_description: 'Call' } });
        nock(SN).patch('/api/now/table/interaction/int-1').reply(200, { result: { sys_id: 'int-1' } });
    }

    afterEach(unmockConnector);

    test('posts the recording on the linked case the first time it arrives', async () => {
        const { servicenow } = mockConnector();
        mockInteraction();
        nock(SN).get('/api/now/table/sys_journal_field').query(true)
            .reply(200, { result: [{ value: '- Call Result: Completed\n', sys_created_on: '2026-11-12 10:00:00' }] });
        nock(SN).get('/api/now/table/interaction_related_record').query(true)
            .reply(200, { result: [{ interaction: 'int-1', document_table: 'sn_customerservice_case', document_id: 'c1' }] });
        const caseNote = nock(SN).patch('/api/now/table/sn_customerservice_case/c1').reply(200, { result: { sys_id: 'c1' } });

        await servicenow.updateCallLog({ user, existingCallLog, authHeader: 'Bearer t', recordingLink: encodeURIComponent('https://rec.test/1'), duration: 30, result: 'Completed' });

        expect(caseNote.isDone()).toBe(true);
    });

    test('does not post again when the recording and details are already on the call log', async () => {
        const { servicenow } = mockConnector();
        const { secondsToHoursMinutesSeconds } = require('@app-connect/core/lib/util');
        mockInteraction();
        nock(SN).get('/api/now/table/sys_journal_field').query(true)
            .reply(200, { result: [{ value: `- Result: Completed\n- Duration: ${secondsToHoursMinutesSeconds(30)}\n- Call recording link: https://rec.test/1\n`, sys_created_on: '2026-11-12 10:00:00' }] });
        const linkLookup = nock(SN).get('/api/now/table/interaction_related_record').query(true).reply(200, { result: [] });

        await servicenow.updateCallLog({ user, existingCallLog, authHeader: 'Bearer t', recordingLink: encodeURIComponent('https://rec.test/1'), duration: 30, result: 'Completed' });

        expect(linkLookup.isDone()).toBe(false);
    });

    test('does nothing on the case for companies with case linking off', async () => {
        const { servicenow } = mockConnector({ caseLinkingOn: false });
        mockInteraction();
        nock(SN).get('/api/now/table/sys_journal_field').query(true)
            .reply(200, { result: [{ value: '- Call Result: Completed\n', sys_created_on: '2026-11-12 10:00:00' }] });
        const linkLookup = nock(SN).get('/api/now/table/interaction_related_record').query(true).reply(200, { result: [] });

        await servicenow.updateCallLog({ user, existingCallLog, authHeader: 'Bearer t', recordingLink: encodeURIComponent('https://rec.test/1'), duration: 30, result: 'Completed' });

        expect(linkLookup.isDone()).toBe(false);
    });

    test('does not post the recording again when the call log has it in its encoded form', async () => {
        const { servicenow } = mockConnector();
        const { secondsToHoursMinutesSeconds } = require('@app-connect/core/lib/util');
        const encodedLink = 'https://ringcentral.github.io/ringcentral-media-reader/?media=https%3A%2F%2Fmedia.ringcentral.com%2Frecording%2F1%2Fcontent';
        mockInteraction();
        nock(SN).get('/api/now/table/sys_journal_field').query(true)
            .reply(200, { result: [{ value: `- Result: Completed\n- Duration: ${secondsToHoursMinutesSeconds(30)}\n- Call recording link: ${encodedLink}\n`, sys_created_on: '2026-11-12 10:00:00' }] });
        const linkLookup = nock(SN).get('/api/now/table/interaction_related_record').query(true).reply(200, { result: [] });

        await servicenow.updateCallLog({ user, existingCallLog, authHeader: 'Bearer t', recordingLink: encodedLink, duration: 30, result: 'Completed' });

        expect(linkLookup.isDone()).toBe(false);
    });

    // RCI-86: auto-log logs the call while it is still going (2 s, "CallConnected"); the final
    // details arrive in an update and must reach the case too.
    test('posts the final duration and result on the case when the update changes them', async () => {
        const { servicenow } = mockConnector();
        mockInteraction();
        let caseNote = null;
        nock(SN).get('/api/now/table/sys_journal_field').query(true)
            .reply(200, { result: [{ value: '- Result: CallConnected\n- Duration: 2 seconds\n', sys_created_on: '2026-11-12 10:00:00' }] });
        nock(SN).get('/api/now/table/interaction_related_record').query(true)
            .reply(200, { result: [{ interaction: 'int-1', document_table: 'sn_customerservice_case', document_id: 'c1' }] });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1', body => { caseNote = body; return true; }).reply(200, { result: { sys_id: 'c1' } });

        await servicenow.updateCallLog({ user, existingCallLog, authHeader: 'Bearer t', duration: 20, result: 'Call connected' });

        expect(caseNote.work_notes).toContain('RingCentral call details updated');
        expect(caseNote.work_notes).toContain('Interaction: IMS0001');
        expect(caseNote.work_notes).toContain('Duration: 20 seconds');
        expect(caseNote.work_notes).toContain('Result: Call connected');
        expect(caseNote.work_notes).not.toContain('Recording:');
    });

    test('reads the call-log note, not a case-link note kept on the interaction', async () => {
        const { servicenow } = mockConnector();
        nock(SN).get('/api/now/table/interaction/int-1').reply(200, { result: { sys_id: 'int-1', number: 'IMS0001', short_description: 'Call' } });
        let interactionPatch = null;
        nock(SN).patch('/api/now/table/interaction/int-1', body => { interactionPatch = body; return true; }).reply(200, { result: { sys_id: 'int-1' } });
        nock(SN).get('/api/now/table/sys_journal_field').query(true).reply(200, { result: [
            { value: '- Contact Number: +16232011860\n- Result: Call connected\n', sys_created_on: '2026-11-12 10:00:00' },
            { value: 'RingCentral call linked to case CS0001006\nInteraction: IMS0001', sys_created_on: '2026-11-12 10:00:05' }
        ] });
        nock(SN).get('/api/now/table/interaction_related_record').query(true).reply(200, { result: [] });

        await servicenow.updateCallLog({ user, existingCallLog, authHeader: 'Bearer t', duration: 30, result: 'Call connected' });

        expect(interactionPatch.work_notes).toContain('- Contact Number: +16232011860');
        expect(interactionPatch.work_notes).not.toContain('RingCentral call linked to case');
    });
});

describe('ServiceNow createCallLog with case linking', () => {
    const user = { id: 'u1', rcAccountId: 'rc-1', dataValues: { id: 'u1', hostname: 'snow.test.service-now.com' }, userSettings: {} };
    const contactInfo = { id: 'contact-1', name: 'Jane Caller' };
    const callLog = { direction: 'Outbound', duration: 30, result: 'Completed', startTime: '2026-11-12T10:00:00Z', sessionId: 'sess-1', recording: { link: 'https://rec.test/9' } };
    let interactionBody = null;

    function mockLogging() {
        nock(SN).get('/api/now/table/sys_user/me').reply(200, { result: { id: 'agent-1' } });
        nock(SN).get('/api/now/table/interaction').query(true).reply(200, { result: [] });
        interactionBody = null;
        nock(SN).post('/api/now/table/interaction', body => { interactionBody = body; return true; })
            .reply(201, { result: { sys_id: 'int-1', number: 'IMS0001' } });
    }

    afterEach(unmockConnector);

    test('sets the interaction direction from the call', async () => {
        const { servicenow } = mockConnector();
        mockLogging();
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [] });

        await servicenow.createCallLog({ user, contactInfo, authHeader: 'Bearer t', callLog, note: 'hi', additionalSubmission: {} });

        expect(interactionBody.direction).toBe('outbound');
    });

    test('links the call to the open case and says so', async () => {
        const { servicenow, isCaseLinkingEnabledForCompany } = mockConnector();
        mockLogging();
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true)
            .reply(200, { result: [snCase({ sys_id: 'c1', number: 'CS0001234' })] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1').reply(200, { result: { sys_id: 'c1' } });

        const result = await servicenow.createCallLog({ user, contactInfo, authHeader: 'Bearer t', callLog, note: 'hi', additionalSubmission: {} });

        expect(result.logId).toBe('int-1');
        expect(result.returnMessage.message).toBe('Call log added and linked to case CS0001234.');
        expect(isCaseLinkingEnabledForCompany).toHaveBeenCalledWith(expect.objectContaining({ companyId: 7 }));
    });

    test('companies with case linking off: no case requests, logs exactly as before', async () => {
        const { servicenow } = mockConnector({ caseLinkingOn: false });
        mockLogging();
        const caseLookup = nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [] });

        const result = await servicenow.createCallLog({ user, contactInfo, authHeader: 'Bearer t', callLog, note: 'hi', additionalSubmission: {} });

        expect(result.returnMessage.message).toBe('Call log added.');
        expect(caseLookup.isDone()).toBe(false);
    });

    test('logs exactly as before when there is no case', async () => {
        const { servicenow } = mockConnector();
        mockLogging();
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true).reply(200, { result: [] });

        const result = await servicenow.createCallLog({ user, contactInfo, authHeader: 'Bearer t', callLog, note: 'hi', additionalSubmission: {} });

        expect(result.logId).toBe('int-1');
        expect(result.returnMessage.message).toBe('Call log added.');
    });

    test('case note follows the "add recording" setting', async () => {
        const { servicenow } = mockConnector();
        mockLogging();
        let noteBody = null;
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true)
            .reply(200, { result: [snCase({ sys_id: 'c1', number: 'CS0001234' })] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/c1', body => { noteBody = body; return true; })
            .reply(200, { result: { sys_id: 'c1' } });

        const noRecordingUser = { ...user, userSettings: { addCallLogRecording: { value: false } } };
        await servicenow.createCallLog({ user: noRecordingUser, contactInfo, authHeader: 'Bearer t', callLog, note: 'hi', additionalSubmission: {} });

        expect(noteBody.work_notes).not.toContain('Recording:');
    });

    test('logged on behalf of an unmapped agent: does not pick the admin\'s case', async () => {
        const { servicenow } = mockConnector({ userMappings: [] });
        mockLogging();
        let noteBody = null;
        nock(SN).get('/api/now/table/sn_customerservice_case').query(true)
            .reply(200, { result: [
                snCase({ sys_id: 'admins', number: 'CS-ADMIN', assigned_to: 'agent-1', sys_updated_on: '2026-11-01 10:00:00' }),
                snCase({ sys_id: 'newer', number: 'CS-NEWER', sys_updated_on: '2026-11-11 10:00:00' })
            ] });
        nock(SN).post('/api/now/table/interaction_related_record').reply(201, { result: { sys_id: 'rel-1' } });
        nock(SN).patch('/api/now/table/sn_customerservice_case/newer', body => { noteBody = body; return true; })
            .reply(200, { result: { sys_id: 'newer' } });

        const result = await servicenow.createCallLog({
            user, contactInfo, authHeader: 'Bearer t', callLog, note: 'hi',
            additionalSubmission: { isAssignedToUser: true, adminAssignedUserRcId: '999' }, hashedAccountId: 'hashed-1'
        });

        expect(result.returnMessage.message).toBe('Call log added and linked to case CS-NEWER.');
        expect(noteBody.work_notes).toContain('Most recently updated open case');
    });
});

export { };
