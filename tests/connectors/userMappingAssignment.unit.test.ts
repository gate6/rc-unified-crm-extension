/* eslint-disable no-undef */
/**
 * Admin "User mapping" used in logging: when a log is made on behalf of an agent
 * (additionalSubmission.isAssignedToUser + adminAssignedUserRcId), the CRM user the admin mapped
 * to that agent is used.
 *   - ServiceNow: the interaction's assigned_to is the mapped user.
 *   - Monday / AgencyZoom: their APIs can't set an author, so an "Assigned Agent:" line names them.
 * Without an assignment (or without a mapping) logging is unchanged.
 */
const nock = require('nock');

process.env.MONDAY_API_URL = 'https://api.monday.test/v2';

const HASHED_ACCOUNT_ID = 'hashed-acc-1';
const MAPPINGS = [
    { crmUserId: 'crm-agent-1', rcExtensionId: ['111', '222'] },
    { crmUserId: 'crm-legacy', rcExtensionId: '333' },
    { crmUserId: 'crm-unmapped', rcExtensionId: [] }
];

function assigned(rcId) {
    return { isAssignedToUser: true, adminAssignedUserRcId: rcId };
}

// Shared mocks: no license DB, no analytics DB, no ServiceNow app DB, mapping row from MAPPINGS.
function mockCommon({ companies }: { companies?: any } = {}) {
    jest.resetModules();
    const findByPk = jest.fn().mockResolvedValue({ userMappings: MAPPINGS });
    jest.doMock('@app-connect/core/models/adminConfigModel', () => ({ AdminConfigModel: { findByPk } }));
    jest.doMock('../../src/connectors/shared/license', () => ({
        validateLicenseOrFail: jest.fn().mockResolvedValue(null),
        getLicenseStatus: jest.fn().mockResolvedValue({ isLicenseValid: true })
    }));
    jest.doMock('../../src/connectors/shared/analytics', () => ({ trackAnalytics: jest.fn() }));
    if (companies) {
        jest.doMock('../../src/connectors/servicenow-models/sequelize', () => ({ sequelize: {} }));
        jest.doMock('../../src/connectors/servicenow-models/init-models', () => {
            const initModels = () => ({ companies: { findOne: jest.fn().mockResolvedValue(companies) } });
            initModels.initModels = initModels;
            return initModels;
        });
    } else {
        jest.doMock('../../src/connectors/servicenow-models/sequelize', () => ({ sequelize: null }));
    }
    return { findByPk };
}

afterEach(() => {
    nock.cleanAll();
    jest.dontMock('@app-connect/core/models/adminConfigModel');
    jest.dontMock('../../src/connectors/shared/license');
    jest.dontMock('../../src/connectors/shared/analytics');
    jest.dontMock('../../src/connectors/servicenow-models/sequelize');
    jest.dontMock('../../src/connectors/servicenow-models/init-models');
});

describe('getAssignedCrmUserId', () => {
    let helper;
    let findByPk;

    beforeEach(() => {
        ({ findByPk } = mockCommon());
        helper = require('../../src/connectors/shared/userMapping');
    }, 60000);

    test('returns the CRM user mapped to the assigned extension', async () => {
        await expect(helper.getAssignedCrmUserId({ additionalSubmission: assigned('222'), hashedAccountId: HASHED_ACCOUNT_ID }))
            .resolves.toBe('crm-agent-1');
        expect(findByPk).toHaveBeenCalledWith(HASHED_ACCOUNT_ID);
    });

    test('matches numbers and older single-string mappings', async () => {
        await expect(helper.getAssignedCrmUserId({ additionalSubmission: assigned(333), hashedAccountId: HASHED_ACCOUNT_ID }))
            .resolves.toBe('crm-legacy');
    });

    test('returns null when the log is not assigned', async () => {
        await expect(helper.getAssignedCrmUserId({ additionalSubmission: { adminAssignedUserRcId: '111' }, hashedAccountId: HASHED_ACCOUNT_ID }))
            .resolves.toBeNull();
        expect(findByPk).not.toHaveBeenCalled();
    });

    test('returns null when the agent has no mapping', async () => {
        await expect(helper.getAssignedCrmUserId({ additionalSubmission: assigned('999'), hashedAccountId: HASHED_ACCOUNT_ID }))
            .resolves.toBeNull();
    });

    test('returns null instead of failing the log when the lookup fails', async () => {
        findByPk.mockRejectedValue(new Error('db down'));
        await expect(helper.getAssignedCrmUserId({ additionalSubmission: assigned('111'), hashedAccountId: HASHED_ACCOUNT_ID }))
            .resolves.toBeNull();
    });
});

describe('ServiceNow createMessageLog assignment', () => {
    const SN = 'https://snow.test.service-now.com';
    let servicenow;
    const user = { id: 'u1', rcAccountId: 'rc-1', dataValues: { id: 'u1', hostname: 'snow.test.service-now.com' }, userSettings: {} };
    const contactInfo = { id: 'contact-1', name: 'Jane Caller', phoneNumber: '+15550001111' };
    const message = { direction: 'Inbound', subject: 'Hello', creationTime: '2026-11-05T10:00:00Z', from: { phoneNumber: '+15550001111' }, to: [{ phoneNumber: '+15550002222' }] };

    beforeEach(() => {
        mockCommon({ companies: { userDetailsPath: 'now/table/sys_user/me', contactTable: 'contact', status: true } });
        const { UserModel } = require('@app-connect/core/models/userModel');
        jest.spyOn(UserModel, 'findOne').mockResolvedValue({ id: 'u1', hostname: 'snow.test.service-now.com' });
        servicenow = require('../../src/connectors/servicenow');
        nock(SN).get('/api/now/table/sys_user/me').reply(200, { result: { id: 'connected-admin' } });
    }, 120000);

    async function logAndCaptureAssignee(additionalSubmission) {
        let posted = null;
        nock(SN).post('/api/now/table/interaction', body => { posted = body; return true; })
            .reply(201, { result: { sys_id: 'int-1' } });
        await servicenow.createMessageLog({ user, contactInfo, authHeader: 'Bearer t', message, additionalSubmission, hashedAccountId: HASHED_ACCOUNT_ID });
        return posted?.assigned_to;
    }

    test('assigns to the mapped CRM user when logged on behalf of an agent', async () => {
        await expect(logAndCaptureAssignee(assigned('111'))).resolves.toBe('crm-agent-1');
    });

    test('keeps the connected user when the log is not assigned', async () => {
        await expect(logAndCaptureAssignee({})).resolves.toBe('connected-admin');
    });

    test('keeps the connected user when the agent has no mapping', async () => {
        await expect(logAndCaptureAssignee(assigned('999'))).resolves.toBe('connected-admin');
    });
});

describe('AgencyZoom createCallLog assignment', () => {
    const AZ = 'https://api.agencyzoom.com';
    let agencyzoom;
    const user = { id: 'az-u1', accessToken: 'az-token', userSettings: {} };
    const contactInfo = { id: 501, name: 'Jane Customer' };
    const callLog = { direction: 'Outbound', duration: 30, result: 'Completed', startTime: '2026-11-05T10:00:00Z' };

    beforeEach(() => {
        mockCommon();
        agencyzoom = require('../../src/connectors/agencyzoom');
    }, 120000);

    async function logAndCaptureNote(additionalSubmission) {
        let posted = null;
        nock(AZ).post('/v1/api/customers/501/notes', body => { posted = body; return true; }).reply(200, { result: true });
        await agencyzoom.createCallLog({ user, contactInfo, callLog, note: 'hi', additionalSubmission, hashedAccountId: HASHED_ACCOUNT_ID });
        return posted?.note || '';
    }

    test('names the mapped staff member when logged on behalf of an agent', async () => {
        nock(AZ).get('/v1/api/employees').reply(200, [
            { id: 'crm-agent-1', firstname: 'Harsha', lastname: 'Lodhi', isActive: true }
        ]);
        await expect(logAndCaptureNote(assigned('111'))).resolves.toContain('Assigned Agent: Harsha Lodhi');
    });

    test('adds no line when the log is not assigned', async () => {
        await expect(logAndCaptureNote({})).resolves.not.toContain('Assigned Agent');
    });
});

describe('Monday createCallLog assignment', () => {
    const MONDAY = 'https://api.monday.test';
    let monday;
    const user = { id: 'm-u1', accessToken: 'monday-token', userSettings: {} };
    const contactInfo = { id: '7001', name: 'Jane Item', boardId: '9001' };
    const callLog = { direction: 'Outbound', duration: 30, result: 'Completed', startTime: '2026-11-05T10:00:00Z' };

    beforeEach(() => {
        mockCommon();
        monday = require('../../src/connectors/monday');
    }, 120000);

    async function logAndCaptureBody(additionalSubmission) {
        let body = null;
        nock(MONDAY).post('/v2', req => req.query.includes('create_update') && (body = req.variables.body, true))
            .reply(200, { data: { create_update: { id: 'upd-1' } } });
        await monday.createCallLog({ contactInfo, callLog, note: 'hi', authHeader: 'Bearer monday-token', user, additionalSubmission, hashedAccountId: HASHED_ACCOUNT_ID });
        return body || '';
    }

    test('names the mapped Monday user when logged on behalf of an agent', async () => {
        nock(MONDAY).post('/v2', req => req.query.includes('users(ids:'))
            .reply(200, { data: { users: [{ id: 'crm-agent-1', name: 'Tejas Tripathi' }] } });
        await expect(logAndCaptureBody(assigned('222'))).resolves.toContain('Assigned Agent: Tejas Tripathi');
    });

    test('adds no line when the log is not assigned', async () => {
        await expect(logAndCaptureBody({})).resolves.not.toContain('Assigned Agent');
    });
});

export { };
