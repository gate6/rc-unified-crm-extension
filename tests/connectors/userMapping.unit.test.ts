/* eslint-disable no-undef */
/**
 * Admin "User mapping" user lists (getUserList) for ServiceNow, AgencyZoom and Monday.
 * Core iterates the result, so each must return an array of { id, name, email }, also on failure.
 */
const nock = require('nock');

process.env.MONDAY_API_URL = 'https://api.monday.test/v2';

const SN_HOST = 'https://snow.test.service-now.com';
const AZ_HOST = 'https://api.agencyzoom.com';

function snUsers(count, offset = 0) {
    return Array.from({ length: count }, (_, i) => ({
        sys_id: `sys-${offset + i}`,
        name: `User ${offset + i}`,
        email: `user${offset + i}@example.com`
    }));
}

describe('ServiceNow getUserList', () => {
    let servicenow;
    let companyFindOne;

    beforeEach(() => {
        jest.resetModules();
        companyFindOne = jest.fn().mockResolvedValue(null);
        jest.doMock('../../src/connectors/servicenow-models/sequelize', () => ({ sequelize: {} }));
        // init-models is loaded both as the module itself and as { initModels }.
        jest.doMock('../../src/connectors/servicenow-models/init-models', () => {
            const initModels = () => ({ companies: { findOne: companyFindOne } });
            initModels.initModels = initModels;
            return initModels;
        });
        servicenow = require('../../src/connectors/servicenow');
    }, 120000);

    afterEach(() => {
        nock.cleanAll();
        jest.dontMock('../../src/connectors/servicenow-models/sequelize');
        jest.dontMock('../../src/connectors/servicenow-models/init-models');
    });

    const user = { hostname: 'snow.test.service-now.com', rcAccountId: 'rc-1' };

    test('returns active users with name fallbacks', async () => {
        nock(SN_HOST)
            .get('/api/now/table/sys_user')
            .query(q => q.sysparm_query === 'active=true^ORDERBYname^ORDERBYsys_id' && q.sysparm_offset === '0')
            .reply(200, {
                result: [
                    { sys_id: 'a1', name: 'Abel Tuter', email: 'abel@example.com' },
                    { sys_id: 'a2', name: '', first_name: '', last_name: '', user_name: 'svc.integration', email: '' }
                ]
            });

        const result = await servicenow.getUserList({ user, authHeader: 'Bearer t' });

        expect(result).toEqual([
            { id: 'a1', name: 'Abel Tuter', email: 'abel@example.com' },
            { id: 'a2', name: 'svc.integration', email: '' }
        ]);
    });

    test('pages through more than 1,000 users', async () => {
        nock(SN_HOST)
            .get('/api/now/table/sys_user')
            .query(q => q.sysparm_offset === '0')
            .reply(200, { result: snUsers(1000) })
            .get('/api/now/table/sys_user')
            .query(q => q.sysparm_offset === '1000')
            .reply(200, { result: snUsers(5, 1000) });

        const result = await servicenow.getUserList({ user, authHeader: 'Bearer t' });

        expect(result).toHaveLength(1005);
        expect(result[1004]).toEqual({ id: 'sys-1004', name: 'User 1004', email: 'user1004@example.com' });
    });

    test('lists only agents (itil role) when callers are stored as users', async () => {
        companyFindOne.mockResolvedValue({ contactTable: 'User' });
        nock(SN_HOST)
            .get('/api/now/table/sys_user')
            .query(q => q.sysparm_query === 'active=true^roles=itil^ORDERBYname^ORDERBYsys_id')
            .reply(200, { result: [{ sys_id: 'agent1', name: 'Agent One', email: 'agent@example.com' }] });

        const result = await servicenow.getUserList({ user, authHeader: 'Bearer t' });

        expect(result).toEqual([{ id: 'agent1', name: 'Agent One', email: 'agent@example.com' }]);
    });

    // Throwing (instead of returning []) stops the extension from replacing every saved mapping
    // with an empty list. Core returns the message as the 400 error body.
    test('throws a clear error when the API fails', async () => {
        nock(SN_HOST).get('/api/now/table/sys_user').query(true).reply(401, { error: { message: 'User Not Authenticated' } });

        await expect(servicenow.getUserList({ user, authHeader: 'Bearer bad' })).rejects.toMatchObject({
            isUserListError: true,
            message: expect.stringContaining("Couldn't load ServiceNow users (HTTP 401)")
        });
    });
});

describe('AgencyZoom getUserList', () => {
    let agencyzoom;
    const user = { accessToken: 'az-token' };

    beforeAll(() => {
        jest.resetModules();
        agencyzoom = require('../../src/connectors/agencyzoom');
    }, 120000);

    afterEach(() => nock.cleanAll());

    test('returns active employees with email', async () => {
        nock(AZ_HOST)
            .get('/v1/api/employees')
            .reply(200, [
                { id: 1, firstname: 'Harsha', lastname: 'Lodhi', email: 'harsha@gate6.com', isActive: true },
                { id: 2, firstname: 'Old', lastname: 'Staff', email: 'old@gate6.com', isActive: false },
                { id: 3, firstname: '', lastname: '', email: 'noname@gate6.com', isActive: true }
            ]);

        const result = await agencyzoom.getUserList({ user });

        expect(result).toEqual([
            { id: 1, name: 'Harsha Lodhi', email: 'harsha@gate6.com' },
            { id: 3, name: 'noname@gate6.com', email: 'noname@gate6.com' }
        ]);
    });

    test('falls back to producers (without "All") when employees fails', async () => {
        nock(AZ_HOST)
            .get('/v1/api/employees').reply(403, { message: 'Forbidden' })
            .get('/v1/api/text-thread/producer')
            .reply(200, { producers: [{ id: 0, name: 'All' }, { id: 7, name: 'Tejas Tripathi' }] });

        const result = await agencyzoom.getUserList({ user });

        expect(result).toEqual([{ id: 7, name: 'Tejas Tripathi', email: '' }]);
    });

    test('falls back to producers when employees returns an unexpected shape', async () => {
        nock(AZ_HOST)
            .get('/v1/api/employees').reply(200, { message: 'not a list' })
            .get('/v1/api/text-thread/producer')
            .reply(200, { producers: [{ id: 7, name: 'Tejas Tripathi' }] });

        const result = await agencyzoom.getUserList({ user });

        expect(result).toEqual([{ id: 7, name: 'Tejas Tripathi', email: '' }]);
    });

    test('throws a clear error when both endpoints fail', async () => {
        nock(AZ_HOST)
            .get('/v1/api/employees').reply(500)
            .get('/v1/api/text-thread/producer').reply(500);

        await expect(agencyzoom.getUserList({ user })).rejects.toMatchObject({
            isUserListError: true,
            message: expect.stringContaining("Couldn't load AgencyZoom users (HTTP 500)")
        });
    });
});

describe('Monday getUserList', () => {
    let monday;
    const MONDAY_HOST = 'https://api.monday.test';
    const user = { accessToken: 'monday-token' };

    beforeAll(() => {
        jest.resetModules();
        monday = require('../../src/connectors/monday');
    }, 120000);

    afterEach(() => nock.cleanAll());

    test('returns enabled users only', async () => {
        nock(MONDAY_HOST)
            .post('/v2', body => body.query.includes('kind: non_guests'))
            .reply(200, {
                data: {
                    users: [
                        { id: '104779186', name: 'Tejas Tripathi', email: 'tejas@gate6.com', enabled: true },
                        { id: '2', name: 'Disabled User', email: 'd@gate6.com', enabled: false }
                    ]
                }
            });

        const result = await monday.getUserList({ user, authHeader: 'Bearer monday-token' });

        expect(result).toEqual([{ id: '104779186', name: 'Tejas Tripathi', email: 'tejas@gate6.com' }]);
    });

    test('second query still drops guests and disabled users', async () => {
        nock(MONDAY_HOST)
            .post('/v2', body => body.query.includes('kind: non_guests'))
            .reply(200, { errors: [{ message: 'Argument not accepted' }] })
            .post('/v2', body => body.query.includes('is_guest'))
            .reply(200, {
                data: {
                    users: [
                        { id: '1', name: 'Member', email: 'm@gate6.com', enabled: true, is_guest: false },
                        { id: '2', name: 'Guest', email: 'g@other.com', enabled: true, is_guest: true },
                        { id: '3', name: 'Disabled', email: 'x@gate6.com', enabled: false, is_guest: false }
                    ]
                }
            });

        const result = await monday.getUserList({ user, authHeader: 'Bearer monday-token' });

        expect(result).toEqual([{ id: '1', name: 'Member', email: 'm@gate6.com' }]);
    });

    test('falls back to the plain query when the extra fields are rejected', async () => {
        nock(MONDAY_HOST)
            .post('/v2', body => body.query.includes('kind: non_guests'))
            .reply(200, { errors: [{ message: 'Argument not accepted' }] })
            .post('/v2', body => body.query.includes('is_guest'))
            .reply(200, { errors: [{ message: 'Field not accepted' }] })
            .post('/v2', body => body.query === 'query { users { id name email } }')
            .reply(200, { data: { users: [{ id: '1', name: 'Member', email: 'm@gate6.com' }] } });

        const result = await monday.getUserList({ user, authHeader: 'Bearer monday-token' });

        expect(result).toEqual([{ id: '1', name: 'Member', email: 'm@gate6.com' }]);
    });

    test('throws a clear error when all queries fail', async () => {
        nock(MONDAY_HOST)
            .post('/v2')
            .times(3)
            .reply(200, { errors: [{ message: 'Not authenticated' }] });

        await expect(monday.getUserList({ user, authHeader: 'Bearer bad' })).rejects.toMatchObject({
            isUserListError: true,
            message: expect.stringContaining("Couldn't load Monday users")
        });
    });
});

export { };
