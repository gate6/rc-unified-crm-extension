/* eslint-disable no-undef */
/**
 * ServiceTitan job management.
 *   - the default job never opens a job while "Can create a new job" is off
 *   - an update rewrites only its own log row, never another log that shares the job's log id
 */
const nock = require('nock');

jest.mock('../../src/connectors/shared/license', () => ({
    getLicenseStatus: jest.fn(async () => ({ isLicenseValid: true })),
    validateLicenseOrFail: jest.fn(async () => null),
    clearLicenseCache: jest.fn()
}));
jest.mock('../../src/connectors/shared/analytics', () => ({ trackAnalytics: jest.fn(async () => {}) }));

const { CallLogModel } = require('@app-connect/core/models/callLogModel');
const { MessageLogModel } = require('@app-connect/core/models/messageLogModel');
// jobs.ts caches job types per tenant, so each test takes a fresh copy of the module.
function freshJobs() {
    let mod;
    jest.isolateModules(() => { mod = require('../../src/connectors/servicetitan-core/jobs'); });
    return mod;
}
const serviceTitan = require('../../src/connectors/servicetitan');

const TENANT = '985994799'; // the integration tenant, so the connector uses the integration host
const HOST = 'https://api-integration.servicetitan.io';
const CRM_BASE = `${HOST}/crm/v2/tenant`;
const JPM = `/jpm/v2/tenant/${TENANT}`;
const CRM = `/crm/v2/tenant/${TENANT}`;
const CUSTOMER = 77;
const JOB_LOG_ID = 'Job/Index/500';

const settings = (values = {}) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, { value: v }]));

function makeUser(userSettings = {}) {
    return {
        id: 'st-user',
        dataValues: {
            id: 'st-user',
            accessToken: 'token',
            platformAdditionalInfo: { tenant: TENANT, st_app_key: 'app-key', expiresAt: Date.now() + 3600000 }
        },
        userSettings: settings(userSettings)
    };
}

function mockNoOpenJobs() {
    nock(HOST).get(`${JPM}/jobs`).query(true).times(4).reply(200, { data: [] });
}

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());

describe('default job', () => {
    test('does not open a job when creating jobs is switched off', async () => {
        mockNoOpenJobs();
        nock(HOST).get(`${JPM}/job-types`).query(true).reply(200, { data: [{ id: 12, name: 'Pipe Leak' }] });
        const createJob = nock(HOST).post(`${JPM}/jobs`).reply(200, { id: 900 });

        const result = await freshJobs().resolveTargetJob({
            user: makeUser({ defaultJobName: 'Pipe Leak', allowCreateJob: false }),
            crmBaseUrl: CRM_BASE, tenantId: TENANT, auth: 'token', stAppKey: 'app-key',
            customerId: CUSTOMER, additionalSubmission: { associatedJob: 'none' }
        });

        expect(result.jobId).toBeNull();
        expect(result.warning).toBe('There is no open Pipe Leak job and creating jobs is switched off, so it was logged to the customer only.');
        expect(createJob.isDone()).toBe(false);
    });

    test('still reuses an open job of that type when creating jobs is switched off', async () => {
        nock(HOST).get(`${JPM}/jobs`).query(q => q.jobStatus === 'Scheduled').reply(200, { data: [{ id: 501, jobTypeId: 12 }] });
        nock(HOST).get(`${JPM}/jobs`).query(q => q.jobStatus !== 'Scheduled').times(3).reply(200, { data: [] });
        nock(HOST).get(`${JPM}/job-types`).query(true).reply(200, { data: [{ id: 12, name: 'Pipe Leak' }] });

        const result = await freshJobs().resolveTargetJob({
            user: makeUser({ defaultJobName: 'pipe leak', allowCreateJob: false }),
            crmBaseUrl: CRM_BASE, tenantId: TENANT, auth: 'token', stAppKey: 'app-key',
            customerId: CUSTOMER, additionalSubmission: {}
        });

        expect(result).toEqual({ jobId: 501 });
    });

    test('opens a job of that type when creating jobs is switched on', async () => {
        mockNoOpenJobs();
        nock(HOST).get(`${JPM}/job-types`).query(true).reply(200, { data: [{ id: 13, name: 'Main line' }] });
        nock(HOST).get(`${CRM}/locations`).query(true).reply(200, { data: [{ id: 300 }] });
        nock(HOST).get(`/settings/v2/tenant/${TENANT}/business-units`).query(true).reply(200, { data: [{ id: 813 }] });
        nock(HOST).get(`/marketing/v2/tenant/${TENANT}/campaigns`).query(true).reply(200, { data: [{ id: 316 }] });
        let payload;
        nock(HOST).post(`${JPM}/jobs`, body => { payload = body; return true; }).reply(200, { id: 901, jobNumber: '901' });

        const result = await freshJobs().resolveTargetJob({
            user: makeUser({ defaultJobName: 'Main line', allowCreateJob: true }),
            crmBaseUrl: CRM_BASE, tenantId: TENANT, auth: 'token', stAppKey: 'app-key',
            customerId: CUSTOMER, additionalSubmission: {}
        });

        expect(result).toEqual({ jobId: 901, createdJobNumber: '901' });
        expect(payload.jobTypeId).toBe(13);
    });

    test('the Default option does not promise a new job when creating jobs is off', () => {
        const jobs = freshJobs();
        const [off] = jobs.buildJobOptions({ jobs: [], allowCreate: false, defaultJobTypeName: 'Pipe Leak' });
        const [on] = jobs.buildJobOptions({ jobs: [], allowCreate: true, defaultJobTypeName: 'Pipe Leak' });
        expect(off.description).toBe("Uses the customer's open Pipe Leak job, if there is one");
        expect(on.description).toBe("Uses the customer's open Pipe Leak job, or opens one");
    });
});

describe('updates touch only their own log row', () => {
    const rowBase = { extensionNumber: '101', hashedExtensionId: 'ext', platform: 'gate6.servicetitan1', userId: 'st-user', contactId: String(CUSTOMER) };

    beforeEach(async () => {
        await CallLogModel.destroy({ where: { userId: 'st-user' } });
        await MessageLogModel.destroy({ where: { userId: 'st-user' } });
    });
    afterAll(async () => {
        await CallLogModel.destroy({ where: { userId: 'st-user' } });
        await MessageLogModel.destroy({ where: { userId: 'st-user' } });
    });

    test('a call update that falls back to the customer leaves other calls on the job alone', async () => {
        const edited = await CallLogModel.create({ ...rowBase, id: 'call-a', sessionId: 'S-A', thirdPartyLogId: JOB_LOG_ID });
        await CallLogModel.create({ ...rowBase, id: 'call-b', sessionId: 'S-B', thirdPartyLogId: JOB_LOG_ID });

        nock(HOST).get(`${CRM}/customers/${CUSTOMER}/notes`).query(true).reply(200, {
            data: [
                { id: 11, createdOn: '2026-12-22T10:00:00Z', text: 'Subject: Call B\nDirection: Outbound\nCall Session ID: S-B' },
                { id: 10, createdOn: '2026-12-22T09:00:00Z', text: 'Subject: Call A\nDirection: Outbound\nCall Session ID: S-A\n\nAgent Notes:\nfirst' }
            ]
        });
        nock(HOST).post(`${CRM}/customers/${CUSTOMER}/notes`).reply(200, { id: 12 });
        nock(HOST).delete(`${CRM}/customers/${CUSTOMER}/notes/10`).reply(200, {});
        // The job note cannot be written, so the log falls back to the customer.
        nock(HOST).post(`${JPM}/jobs/500/notes`).reply(500, { title: 'boom' });

        const result = await serviceTitan.updateCallLog({ user: makeUser(), existingCallLog: edited, note: 'edited' });

        expect(result.logId).toBe(`customer/${CUSTOMER}`);
        expect(result.returnMessage.messageType).toBe('warning');
        const rows = await CallLogModel.findAll({ where: { userId: 'st-user' }, raw: true });
        const byId = Object.fromEntries(rows.map(r => [r.id, r.thirdPartyLogId]));
        expect(byId).toEqual({ 'call-a': `customer/${CUSTOMER}`, 'call-b': JOB_LOG_ID });
    });

    test('a message update moves only its own conversation, never another thread on the job', async () => {
        await MessageLogModel.create({ ...rowBase, id: 'm1', conversationId: 'c1', conversationLogId: 'c1', thirdPartyLogId: JOB_LOG_ID });
        const edited = await MessageLogModel.create({ ...rowBase, id: 'm2', conversationId: 'c1', conversationLogId: 'c1', thirdPartyLogId: JOB_LOG_ID });
        await MessageLogModel.create({ ...rowBase, id: 'm3', conversationId: 'c2', conversationLogId: 'c2', thirdPartyLogId: JOB_LOG_ID });

        nock(HOST).get(`${CRM}/customers/${CUSTOMER}/notes`).query(true).reply(200, {
            data: [{ id: 20, createdOn: '2026-12-22T09:00:00Z', text: 'Conversation with +16235550100:\n[2026-12-22 09:00:00 AM] Agent: hello' }]
        });
        nock(HOST).post(`${CRM}/customers/${CUSTOMER}/notes`).reply(200, { id: 21 });
        nock(HOST).delete(`${CRM}/customers/${CUSTOMER}/notes/20`).reply(200, {});
        nock(HOST).post(`${JPM}/jobs/500/notes`).reply(500, { title: 'boom' });

        const result = await serviceTitan.updateMessageLog({
            user: makeUser(),
            contactInfo: { id: CUSTOMER, name: 'Test Customer', phoneNumber: '+16235550100' },
            existingMessageLog: edited,
            message: {
                direction: 'Inbound', subject: 'reply', creationTime: '2026-12-22T09:01:00Z',
                from: { phoneNumber: '+16235550100' }, to: [{ phoneNumber: '+16235550199' }]
            }
        });

        expect(result.logId).toBe(`customer/${CUSTOMER}`);
        const rows = await MessageLogModel.findAll({ where: { userId: 'st-user' }, raw: true });
        const byId = Object.fromEntries(rows.map(r => [r.id, r.thirdPartyLogId]));
        expect(byId).toEqual({ m1: `customer/${CUSTOMER}`, m2: `customer/${CUSTOMER}`, m3: JOB_LOG_ID });
    });
});

describe('new job summary', () => {
    test('uses the right article and writes SMS in capitals', () => {
        const { newJobSummaryFor } = serviceTitan.__test;
        expect(newJobSummaryFor('call', 'Outbound')).toBe('Opened from an outbound RingCentral call.');
        expect(newJobSummaryFor('call', 'Inbound')).toBe('Opened from an inbound RingCentral call.');
        expect(newJobSummaryFor('sms', 'Outbound')).toBe('Opened from an outbound RingCentral SMS.');
        expect(newJobSummaryFor('call')).toBe('Opened from a RingCentral call.');
    });
});

export {};
