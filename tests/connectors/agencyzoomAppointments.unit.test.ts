/* eslint-disable no-undef */
/**
 * AgencyZoom appointments (gate6 test connector only), stored as AgencyZoom meeting tasks.
 *   - list = open, time-specific tasks in the requested UTC window
 *   - create = POST /tasks (type meeting, timeSpecific, customerId, wall-clock dueDatetime)
 *   - update = PUT /tasks/{id} with every field resent; the /status route's { status } is honoured
 *   - confirm = "[Confirmed] " title prefix; cancel = DELETE /tasks/{id}
 *   - an expired JWT (401) logs in again once
 *   - production 'agencyzoom' does not expose any appointment interface
 */
const nock = require('nock');

const AZ = 'https://api.agencyzoom.com';
const {
    createAppointmentInterfaces, withAppointments, mapAppointment, contactIds, parseRange,
    offsetMinutes, zoneName, toAgencyZoomTime, fromAgencyZoomTime, CONFIRMED_PREFIX,
    assigneeIdSetting, settingValue
} = require('../../src/connectors/agencyzoom/appointments');

function makeHelpers(options: { licenseError?: any, tokens?: string[] } = {}) {
    const tokens = [...(options.tokens ?? ['jwt-1'])];
    return {
        validateLicenseOrFail: jest.fn(async () => options.licenseError ?? null),
        getRefreshedAuthToken: jest.fn(async (u: any) => {
            if (u.accessToken) return u.accessToken;
            u.accessToken = tokens.shift() ?? 'jwt-x';
            return u.accessToken;
        })
    };
}

// UTC-5 user: 15:00Z is 10:00 local.
const makeUser = (overrides: Record<string, any> = {}) => ({ accessToken: 'jwt-1', timezoneOffset: '-05:00', platformAdditionalInfo: { username: 'agent@x.test' }, ...overrides });
// A user whose stored App Connect task ids are `ids`.
const listUser = (ids: string[], overrides: Record<string, any> = {}) => makeUser({ platformAdditionalInfo: { username: 'agent@x.test', appointmentTaskIds: ids }, ...overrides });

const task = (overrides: Record<string, any> = {}) => ({
    id: 501,
    title: 'Policy review',
    status: 0,
    taskDateTime: '2026-12-15 10:00:00',
    dueDate: '2026-12-15',
    duration: 45,
    comments: 'Bring renewal docs',
    timeSpecific: true,
    customerName: 'Jane Doe',
    customerId: 77,
    customerType: 'customer',
    assignees: [{ id: 6818, firstname: 'A', lastname: 'Agent' }],
    ...overrides
});

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());
afterAll(() => nock.enableNetConnect());

describe('helpers', () => {
    test('reads the user offset the way formatDateTime does', () => {
        expect(offsetMinutes({ timezoneOffset: '-05:00' })).toBe(-300);
        expect(offsetMinutes({ timezoneOffset: '+05:30' })).toBe(330);
        expect(offsetMinutes({ timezoneOffset: -300 })).toBe(-300);
        expect(offsetMinutes({ timezoneOffset: '-5' })).toBe(-300);
        expect(offsetMinutes({})).toBe(0);
        expect(offsetMinutes({ timezoneOffset: 'nonsense' })).toBe(0);
    });

    test('converts between UTC and AgencyZoom wall clock', () => {
        const u = makeUser();
        expect(toAgencyZoomTime('2026-12-15T15:00:00Z', u)).toBe('2026-12-15 10:00:00');
        expect(fromAgencyZoomTime('2026-12-15 10:00:00', u).toISOString()).toBe('2026-12-15T15:00:00.000Z');
        expect(fromAgencyZoomTime('2026-12-15T10:00:00-05:00', u).toISOString()).toBe('2026-12-15T15:00:00.000Z');
        expect(fromAgencyZoomTime('2026-12-15', u)).toBeNull();
        expect(fromAgencyZoomTime('', u)).toBeNull();
    });

    test('the zone name stored at login wins, with daylight saving', () => {
        const u = makeUser({ timezoneOffset: '+05:30', platformAdditionalInfo: { username: 'a', timezoneName: 'US/Eastern' } });
        expect(zoneName(u)).toBe('US/Eastern');
        // Winter: UTC-5. Summer: UTC-4.
        expect(toAgencyZoomTime('2026-12-15T15:00:00Z', u)).toBe('2026-12-15 10:00:00');
        expect(toAgencyZoomTime('2026-07-15T15:00:00Z', u)).toBe('2026-07-15 11:00:00');
        expect(fromAgencyZoomTime('2026-07-15 11:00:00', u).toISOString()).toBe('2026-07-15T15:00:00.000Z');
        expect(fromAgencyZoomTime('2026-12-15', u)).toBeNull();
    });

    test('an unknown zone name falls back to the offset', () => {
        const u = makeUser({ platformAdditionalInfo: { username: 'a', timezoneName: 'Mars/Olympus' } });
        expect(zoneName(u)).toBeNull();
        expect(toAgencyZoomTime('2026-07-15T15:00:00Z', u)).toBe('2026-07-15 10:00:00');
    });

    test('the agencyTimezone setting wins over the stored RingCentral zone; unknown or blank names are ignored', () => {
        const pai = { username: 'a', timezoneName: 'America/Phoenix' };
        expect(zoneName(makeUser({ platformAdditionalInfo: pai, userSettings: { agencyTimezone: { value: 'America/New_York' } } }))).toBe('America/New_York');
        expect(zoneName(makeUser({ platformAdditionalInfo: pai, dataValues: { userSettings: { agencyTimezone: { value: 'America/Chicago' } } } }))).toBe('America/Chicago');
        expect(zoneName(makeUser({ platformAdditionalInfo: pai, userSettings: { agencyTimezone: { value: 'Mars/Olympus' } } }))).toBe('America/Phoenix');
        expect(zoneName(makeUser({ platformAdditionalInfo: pai, userSettings: { agencyTimezone: { value: '  ' } } }))).toBe('America/Phoenix');
        expect(zoneName(makeUser({ platformAdditionalInfo: pai }))).toBe('America/Phoenix');
        expect(settingValue({ userSettings: { x: { value: 1 } } }, 'x')).toBe(1);
        expect(settingValue({}, 'x')).toBeUndefined();
    });

    test('10:00 IST (04:30Z) with a Phoenix RingCentral zone: Phoenix wall clock without the setting, Ohio with it', () => {
        const pai = { username: 'a', timezoneName: 'America/Phoenix' };
        const rcOnly = makeUser({ platformAdditionalInfo: pai });
        const agency = makeUser({ platformAdditionalInfo: pai, userSettings: { agencyTimezone: { value: 'America/New_York' } } });
        expect(toAgencyZoomTime('2026-12-15T04:30:00Z', rcOnly)).toBe('2026-12-14 21:30:00');
        expect(toAgencyZoomTime('2026-12-15T04:30:00Z', agency)).toBe('2026-12-14 23:30:00');
        expect(fromAgencyZoomTime('2026-12-14 23:30:00', agency).toISOString()).toBe('2026-12-15T04:30:00.000Z');
        expect(fromAgencyZoomTime('2026-12-14 21:30:00', rcOnly).toISOString()).toBe('2026-12-15T04:30:00.000Z');
    });

    test('daylight saving follows the agency zone', () => {
        // Phoenix has no daylight saving; New York does.
        const agency = makeUser({ platformAdditionalInfo: { username: 'a', timezoneName: 'America/Phoenix' }, userSettings: { agencyTimezone: { value: 'America/New_York' } } });
        expect(toAgencyZoomTime('2026-07-15T15:00:00Z', agency)).toBe('2026-07-15 11:00:00');
        expect(toAgencyZoomTime('2026-01-15T15:00:00Z', agency)).toBe('2026-01-15 10:00:00');
        expect(fromAgencyZoomTime('2026-07-15 11:00:00', agency).toISOString()).toBe('2026-07-15T15:00:00.000Z');
        expect(fromAgencyZoomTime('2026-01-15 10:00:00', agency).toISOString()).toBe('2026-01-15T15:00:00.000Z');
    });

    test('assigneeIdSetting reads "177563" and "#177563"; anything else is null', () => {
        const withId = (value: any) => ({ userSettings: { assigneeId: { value } } });
        expect(assigneeIdSetting(withId('177563'))).toBe(177563);
        expect(assigneeIdSetting(withId(' #177563 '))).toBe(177563);
        expect(assigneeIdSetting(withId(177563))).toBe(177563);
        expect(assigneeIdSetting(withId('agent'))).toBeNull();
        expect(assigneeIdSetting(withId('0'))).toBeNull();
        expect(assigneeIdSetting(withId(''))).toBeNull();
        expect(assigneeIdSetting({})).toBeNull();
    });

    test('maps a task to an appointment', () => {
        expect(mapAppointment(task(), makeUser())).toEqual({
            id: '501',
            thirdPartyAppointmentId: '501',
            title: 'Policy review',
            description: 'Bring renewal docs',
            notes: 'Bring renewal docs',
            participantName: 'Jane Doe',
            startTimeUtc: '2026-12-15T15:00:00.000Z',
            durationMinutes: 45,
            status: 'scheduled',
            agencyZoomStatus: 0,
            contactId: '77',
            contactType: 'customer',
            attendees: [{ id: '77', name: 'Jane Doe', type: 'Contact' }]
        });
    });

    test('maps statuses: confirmed prefix, done, cancelled', () => {
        const u = makeUser();
        const confirmed = mapAppointment(task({ title: `${CONFIRMED_PREFIX}Policy review` }), u);
        expect(confirmed.status).toBe('confirmed');
        expect(confirmed.title).toBe('Policy review');
        expect(mapAppointment(task({ status: 1 }), u).status).toBe('completed');
        expect(mapAppointment(task({ status: 2 }), u).status).toBe('cancelled');
    });

    test('takes numeric customer ids from the payload', () => {
        expect(contactIds({ contacts: [{ id: 77 }, { id: 'createNewContact' }, { id: '78' }, { id: 77 }] })).toEqual(['77', '78']);
        expect(contactIds({ contactId: '9' })).toEqual(['9']);
        expect(contactIds({})).toEqual([]);
    });

    test('parses named ranges', () => {
        expect(parseRange('upcoming')).toHaveProperty('startDate');
        expect(parseRange('{"startDate":"2026-12-01","endDate":"2026-12-02"}')).toEqual({ startDate: '2026-12-01', endDate: '2026-12-02' });
        expect(parseRange('bogus')).toBeNull();
    });
});

describe('registration', () => {
    test('withAppointments needs appointmentHelpers', () => {
        expect(() => withAppointments({})).toThrow(/appointmentHelpers/);
        const wrapped = withAppointments({ findContact: 'kept', appointmentHelpers: makeHelpers() });
        expect(wrapped.findContact).toBe('kept');
        expect(typeof wrapped.createAppointment).toBe('function');
    });

    test('the AgencyZoom connector exports the helpers but no appointment interface', () => {
        const agencyzoom = require('../../src/connectors/agencyzoom');
        expect(typeof agencyzoom.appointmentHelpers.validateLicenseOrFail).toBe('function');
        expect(typeof agencyzoom.appointmentHelpers.getRefreshedAuthToken).toBe('function');
        expect(agencyzoom.createAppointment).toBeUndefined();
        expect(agencyzoom.listAppointments).toBeUndefined();
    });
});

describe('listAppointments', () => {
    test('lists open time-specific tasks in the window, sorted, and skips the rest', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        let body: any;
        nock(AZ).post('/v1/api/tasks/list', b => { body = b; return true; })
            .matchHeader('authorization', 'Bearer jwt-1')
            .reply(200, {
                totalCount: 5,
                tasks: [
                    task({ id: 2, taskDateTime: '2026-12-16 09:00:00' }),
                    task({ id: 1 }),
                    task({ id: 3, timeSpecific: false }),
                    task({ id: 4, status: 2 }),
                    task({ id: 5, taskDateTime: '2027-02-01 09:00:00' }),
                    // Another user's time-specific task in the window: not ours.
                    task({ id: 6, title: 'Gail Call', assignees: [{ id: 999 }] })
                ]
            });
        const result = await api.listAppointments({ user: listUser(['1', '2', '3', '4', '5']), range: { startDate: '2026-12-15', endDate: '2026-12-20' } });
        expect(body).toEqual({ page: 0, pageSize: 200, status: 0 });
        expect(result.appointments.map((a: any) => a.id)).toEqual(['1', '2']);
    });

    const agencyTasks = () => [
        task({ id: 11, title: 'Created by App Connect', assignees: [{ id: 999 }] }),
        task({ id: 12, title: 'Assigned to me', assignees: [{ id: 177563 }] }),
        task({ id: 13, title: 'ToDo', assignees: [{ id: 999 }] }),
        task({ id: 14, title: 'Gail Test', assignees: [] }),
        task({ id: 15, title: 'Mine but untimed', timeSpecific: false, assignees: [{ id: 177563 }] }),
        task({ id: 16, title: 'Mine but cancelled', status: 2, assignees: [{ id: 177563 }] })
    ];
    const oneDay = { startDate: '2026-12-15', endDate: '2026-12-15' };

    test('without the assignee setting, only tasks App Connect created are listed', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).post('/v1/api/tasks/list').reply(200, { totalCount: 6, tasks: agencyTasks() });
        const result = await api.listAppointments({ user: listUser(['11']), range: oneDay });
        expect(result.appointments.map((a: any) => a.id)).toEqual(['11']);
    });

    test('with the assignee setting, tasks assigned to that user are listed too; others are not', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).post('/v1/api/tasks/list').reply(200, { totalCount: 6, tasks: agencyTasks() });
        const result = await api.listAppointments({ user: listUser(['11'], { userSettings: { assigneeId: { value: '#177563' } } }), range: oneDay });
        expect(result.appointments.map((a: any) => a.id).sort()).toEqual(['11', '12']);
    });

    test('the assignee setting alone is enough', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).post('/v1/api/tasks/list').reply(200, { totalCount: 6, tasks: agencyTasks() });
        const result = await api.listAppointments({ user: makeUser({ userSettings: { assigneeId: { value: '177563' } } }), range: oneDay });
        expect(result.appointments.map((a: any) => a.id)).toEqual(['12']);
    });

    test('no stored ids and no assignee setting: an empty list, without asking AgencyZoom', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        const scope = nock(AZ).post('/v1/api/tasks/list').reply(200, { totalCount: 6, tasks: agencyTasks() });
        expect(await api.listAppointments({ user: makeUser(), range: oneDay })).toEqual({ appointments: [] });
        expect(await api.listAppointments({ user: listUser([]), range: oneDay })).toEqual({ appointments: [] });
        expect(scope.isDone()).toBe(false);
    });

    test('pages until totalCount is reached', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        const page0 = Array.from({ length: 200 }, (_, i) => task({ id: 1000 + i }));
        nock(AZ).post('/v1/api/tasks/list', b => b.page === 0).reply(200, { totalCount: 201, tasks: page0 });
        nock(AZ).post('/v1/api/tasks/list', b => b.page === 1).reply(200, { totalCount: 201, tasks: [task({ id: 9 })] });
        const result = await api.listAppointments({ user: makeUser({ userSettings: { assigneeId: { value: '6818' } } }), range: { startDate: '2026-12-15', endDate: '2026-12-15' } });
        expect(result.appointments).toHaveLength(201);
        expect(nock.isDone()).toBe(true);
    });

    test('logs in again once when the token has expired', async () => {
        const helpers = makeHelpers({ tokens: ['jwt-2'] });
        const api = createAppointmentInterfaces(helpers);
        const u = listUser(['501']);
        nock(AZ).post('/v1/api/tasks/list').matchHeader('authorization', 'Bearer jwt-1').reply(401, { error: 'expired' });
        nock(AZ).post('/v1/api/tasks/list').matchHeader('authorization', 'Bearer jwt-2').reply(200, { totalCount: 1, tasks: [task()] });
        const result = await api.listAppointments({ user: u, range: { startDate: '2026-12-15', endDate: '2026-12-15' } });
        expect(result.appointments).toHaveLength(1);
        expect(u.accessToken).toBe('jwt-2');
    });

    test('a second 401 goes to core', async () => {
        const api = createAppointmentInterfaces(makeHelpers({ tokens: ['jwt-2'] }));
        nock(AZ).post('/v1/api/tasks/list').times(2).reply(401, { error: 'expired' });
        await expect(api.listAppointments({ user: listUser(['501']), range: 'upcoming' })).rejects.toMatchObject({ response: { status: 401 } });
    });

    test('a 400 is shown with AgencyZoom\'s wording', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).post('/v1/api/tasks/list').reply(400, { error: 'Bad filter', fieldErrors: [{ field: 'page', message: 'invalid' }] });
        const result = await api.listAppointments({ user: listUser(['501']), range: 'upcoming' });
        expect(result.successful).toBe(false);
        expect(result.returnMessage.message).toBe('AgencyZoom could not list appointments (HTTP 400: Bad filter; page: invalid).');
    });

    test('returns the license error without calling AgencyZoom', async () => {
        const licenseError = { successful: false, returnMessage: { message: 'No license' } };
        const api = createAppointmentInterfaces(makeHelpers({ licenseError }));
        expect(await api.listAppointments({ user: makeUser(), range: 'upcoming' })).toBe(licenseError);
    });
});

describe('createAppointment', () => {
    test('creates a meeting task in the user\'s wall clock and reads it back', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        let body: any;
        nock(AZ).post('/v1/api/tasks', b => { body = b; return true; }).reply(200, { result: true, id: 501 });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        const result = await api.createAppointment({
            user: makeUser(),
            payload: { title: ' Policy review ', startTimeUtc: '2026-12-15T15:00:00Z', durationMinutes: 45, summary: 'Bring renewal docs', contacts: [{ id: 77, name: 'Jane Doe' }] }
        });
        expect(body).toEqual({
            title: 'Policy review',
            dueDatetime: '2026-12-15 10:00:00',
            duration: 45,
            type: 'meeting',
            timeSpecific: true,
            customerId: 77,
            comments: 'Bring renewal docs'
        });
        expect(result.appointmentId).toBe('501');
        expect(result.appointment.startTimeUtc).toBe('2026-12-15T15:00:00.000Z');
        expect(result.returnMessage.messageType).toBe('success');
    });

    test('with the settings: dueDatetime in the agency zone and the assignee', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        let body: any;
        nock(AZ).post('/v1/api/tasks', b => { body = b; return true; }).reply(200, { result: true, id: 503 });
        nock(AZ).get('/v1/api/tasks/503').reply(200, task({ id: 503, taskDateTime: '2026-12-14 23:30:00', assignees: [{ id: 177563 }] }));
        const user = makeUser({
            platformAdditionalInfo: { username: 'a', timezoneName: 'America/Phoenix' },
            userSettings: { agencyTimezone: { value: 'America/New_York' }, assigneeId: { value: '#177563' } }
        });
        const result = await api.createAppointment({ user, payload: { title: 'Review', startTimeUtc: '2026-12-15T04:30:00Z', contacts: [{ id: 30928056 }] } });
        expect(body.dueDatetime).toBe('2026-12-14 23:30:00');
        expect(body.assigneeId).toBe(177563);
        expect(body.customerId).toBe(30928056);
        expect(result.appointment.startTimeUtc).toBe('2026-12-15T04:30:00.000Z');
    });

    test('without the settings: no assigneeId and the RingCentral-zone dueDatetime as before', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        let body: any;
        nock(AZ).post('/v1/api/tasks', b => { body = b; return true; }).reply(200, { result: true, id: 504 });
        nock(AZ).get('/v1/api/tasks/504').reply(200, task({ id: 504 }));
        await api.createAppointment({ user: makeUser({ platformAdditionalInfo: { username: 'a', timezoneName: 'America/Phoenix' } }), payload: { startTimeUtc: '2026-12-15T04:30:00Z', contacts: [{ id: 77 }] } });
        expect(body.dueDatetime).toBe('2026-12-14 21:30:00');
        expect(body).not.toHaveProperty('assigneeId');
    });

    test('stores the new task id first in appointmentTaskIds, capped at 500', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).post('/v1/api/tasks').reply(200, { result: true, id: 9001 });
        nock(AZ).get('/v1/api/tasks/9001').reply(200, task({ id: 9001 }));
        const existing = Array.from({ length: 500 }, (_, i) => String(1000 + i));
        const update = jest.fn(async (_values: any) => {});
        const user = listUser(['1500', ...existing.slice(0, 499)], { update });
        await api.createAppointment({ user, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: 77 }] } });
        const saved = update.mock.calls[0][0].platformAdditionalInfo;
        expect(saved.username).toBe('agent@x.test');
        expect(saved.appointmentTaskIds).toHaveLength(500);
        expect(saved.appointmentTaskIds.slice(0, 2)).toEqual(['9001', '1500']);
        expect(saved.appointmentTaskIds[499]).toBe('1497');
    });

    test('an id already stored moves to the front instead of repeating', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).post('/v1/api/tasks').reply(200, { result: true, id: 12 });
        nock(AZ).get('/v1/api/tasks/12').reply(200, task({ id: 12 }));
        const update = jest.fn(async (_values: any) => {});
        await api.createAppointment({ user: listUser(['11', '12'], { update }), payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: 77 }] } });
        expect(update.mock.calls[0][0].platformAdditionalInfo.appointmentTaskIds).toEqual(['12', '11']);
    });

    test('a failed save of the task id does not block the create', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).post('/v1/api/tasks').reply(200, { result: true, id: 9002 });
        nock(AZ).get('/v1/api/tasks/9002').reply(200, task({ id: 9002 }));
        const update = jest.fn(async (_values: any) => { throw new Error('db down'); });
        const result = await api.createAppointment({ user: makeUser({ update }), payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: 77 }] } });
        expect(update).toHaveBeenCalled();
        expect(result.appointmentId).toBe('9002');
        expect(result.returnMessage.messageType).toBe('success');
    });

    test('defaults: title "Appointment", 60 minutes, no comments', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        let body: any;
        nock(AZ).post('/v1/api/tasks', b => { body = b; return true; }).reply(200, { id: 502 });
        nock(AZ).get('/v1/api/tasks/502').reply(500);
        const result = await api.createAppointment({ user: makeUser({ timezoneOffset: null }), payload: { startTimeUtc: '2026-12-15T15:00:00Z', contactId: '77' } });
        expect(body.title).toBe('Appointment');
        expect(body.duration).toBe(60);
        expect(body.dueDatetime).toBe('2026-12-15 15:00:00');
        expect(body).not.toHaveProperty('comments');
        // The read-back failed, so the appointment comes from the request.
        expect(result.appointment.startTimeUtc).toBe('2026-12-15T15:00:00.000Z');
    });

    test('needs a customer and a start time', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        expect((await api.createAppointment({ user: makeUser(), payload: { startTimeUtc: '2026-12-15T15:00:00Z' } })).returnMessage.message)
            .toBe('Please add the AgencyZoom customer this appointment is for.');
        expect((await api.createAppointment({ user: makeUser(), payload: { contacts: [{ id: 77 }] } })).returnMessage.message)
            .toBe('Please choose a start time for the appointment.');
    });

    test('shows AgencyZoom\'s refusal', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).post('/v1/api/tasks').reply(400, { error: 'Customer not found' });
        const result = await api.createAppointment({ user: makeUser(), payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: 77 }] } });
        expect(result.returnMessage.message).toBe('AgencyZoom did not accept this appointment: Customer not found.');
    });

    test('a reply without an id is a failure', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).post('/v1/api/tasks').reply(200, { result: false, message: 'Not allowed' });
        const result = await api.createAppointment({ user: makeUser(), payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: 77 }] } });
        expect(result.successful).toBe(false);
        expect(result.returnMessage.message).toBe('AgencyZoom did not create the appointment: Not allowed.');
    });
});

describe('refreshAppointment', () => {
    test('returns the mapped task', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        expect((await api.refreshAppointment({ user: makeUser(), appointmentId: '501' })).appointment.id).toBe('501');
    });

    test('a missing task says so', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).get('/v1/api/tasks/501').reply(404, {});
        expect((await api.refreshAppointment({ user: makeUser(), appointmentId: '501' })).returnMessage.message).toBe('This appointment no longer exists in AgencyZoom.');
        expect((await api.refreshAppointment({ user: makeUser(), appointmentId: 'abc' })).returnMessage.message).toBe('This appointment no longer exists in AgencyZoom.');
    });
});

describe('updateAppointment', () => {
    test('resends every field with the new time, duration, title and notes', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        let body: any;
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        nock(AZ).put('/v1/api/tasks/501', b => { body = b; return true; }).reply(200, { result: true, id: 501 });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ taskDateTime: '2026-12-16 11:30:00', duration: 30, title: 'Renewal call', comments: 'New notes' }));
        const result = await api.updateAppointment({
            user: makeUser(), appointmentId: '501',
            patchBody: { startTimeUtc: '2026-12-16T16:30:00Z', durationMinutes: 30, title: 'Renewal call', summary: 'New notes' }
        });
        expect(body).toEqual({
            title: 'Renewal call',
            comments: 'New notes',
            duration: 30,
            type: 'meeting',
            timeSpecific: true,
            dueDatetime: '2026-12-16 11:30:00',
            customerId: 77,
            assigneeId: 6818,
            status: 0
        });
        expect(result.appointment.startTimeUtc).toBe('2026-12-16T16:30:00.000Z');
    });

    test('keeps an existing assignee, or adds the setting when the task has none', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        const bodies: any[] = [];
        const user = makeUser({ userSettings: { assigneeId: { value: '177563' } } });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        nock(AZ).put('/v1/api/tasks/501', b => { bodies.push(b); return true; }).reply(200, { result: true });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ duration: 30 }));
        await api.updateAppointment({ user, appointmentId: '501', patchBody: { durationMinutes: 30 } });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ assignees: [] }));
        nock(AZ).put('/v1/api/tasks/501', b => { bodies.push(b); return true; }).reply(200, { result: true });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ duration: 30 }));
        await api.updateAppointment({ user, appointmentId: '501', patchBody: { durationMinutes: 30 } });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ assignees: [] }));
        nock(AZ).put('/v1/api/tasks/501', b => { bodies.push(b); return true; }).reply(200, { result: true });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ duration: 30 }));
        await api.updateAppointment({ user: makeUser(), appointmentId: '501', patchBody: { durationMinutes: 30 } });
        expect(bodies[0].assigneeId).toBe(6818);
        expect(bodies[1].assigneeId).toBe(177563);
        expect(bodies[2]).not.toHaveProperty('assigneeId');
    });

    test('a lead task stays linked to the lead', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        let body: any;
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ customerType: 'lead' }));
        nock(AZ).put('/v1/api/tasks/501', b => { body = b; return true; }).reply(200, { result: true });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ customerType: 'lead', duration: 90 }));
        await api.updateAppointment({ user: makeUser(), appointmentId: '501', patchBody: { durationMinutes: 90 } });
        expect(body.leadId).toBe(77);
        expect(body).not.toHaveProperty('customerId');
    });

    test('nothing changed: no PUT', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        const result = await api.updateAppointment({ user: makeUser(), appointmentId: '501', patchBody: { startTimeUtc: '2026-12-15T15:00:00Z', title: 'Policy review', summary: 'Bring renewal docs' } });
        expect(result.appointment.id).toBe('501');
        expect(nock.isDone()).toBe(true);
    });

    test('a confirmed title keeps its prefix; status scheduled removes it', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        const bodies: any[] = [];
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ title: `${CONFIRMED_PREFIX}Policy review` }));
        nock(AZ).put('/v1/api/tasks/501', b => { bodies.push(b); return true; }).reply(200, { result: true });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        await api.updateAppointment({ user: makeUser(), appointmentId: '501', patchBody: { title: 'Annual review' } });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ title: `${CONFIRMED_PREFIX}Policy review` }));
        nock(AZ).put('/v1/api/tasks/501', b => { bodies.push(b); return true; }).reply(200, { result: true });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        await api.updateAppointment({ user: makeUser(), appointmentId: '501', patchBody: { status: 'scheduled' } });
        expect(bodies[0].title).toBe(`${CONFIRMED_PREFIX}Annual review`);
        expect(bodies[1].title).toBe('Policy review');
    });

    test('status cancelled and confirmed are routed', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        nock(AZ).delete('/v1/api/tasks/501').reply(200, { result: true });
        expect((await api.updateAppointment({ user: makeUser(), appointmentId: '501', patchBody: { status: 'canceled' } })).returnMessage.message)
            .toBe('Appointment cancelled and removed from AgencyZoom.');
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        nock(AZ).put('/v1/api/tasks/501').reply(200, { result: true });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ title: `${CONFIRMED_PREFIX}Policy review` }));
        expect((await api.updateAppointment({ user: makeUser(), appointmentId: '501', patchBody: { status: 'confirmed' } })).appointment.status).toBe('confirmed');
    });

    test('a missing task says so', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).get('/v1/api/tasks/501').reply(400, { error: 'Task not found' });
        expect((await api.updateAppointment({ user: makeUser(), appointmentId: '501', patchBody: { title: 'x' } })).returnMessage.message).toBe('This appointment no longer exists in AgencyZoom.');
    });
});

describe('confirmAppointment', () => {
    test('adds the prefix once', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        let body: any;
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        nock(AZ).put('/v1/api/tasks/501', b => { body = b; return true; }).reply(200, { result: true });
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ title: `${CONFIRMED_PREFIX}Policy review` }));
        const result = await api.confirmAppointment({ user: makeUser(), appointmentId: '501' });
        expect(body.title).toBe(`${CONFIRMED_PREFIX}Policy review`);
        expect(result.returnMessage.message).toBe('Appointment confirmed.');

        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ title: `${CONFIRMED_PREFIX}Policy review` }));
        expect((await api.confirmAppointment({ user: makeUser(), appointmentId: '501' })).appointment.status).toBe('confirmed');
        expect(nock.isDone()).toBe(true);
    });

    test('refuses a cancelled task', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ status: 2 }));
        expect((await api.confirmAppointment({ user: makeUser(), appointmentId: '501' })).successful).toBe(false);
    });
});

describe('cancelAppointment', () => {
    test('deletes the task', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        nock(AZ).delete('/v1/api/tasks/501').reply(200, { result: true });
        const result = await api.cancelAppointment({ user: makeUser(), appointmentId: '501' });
        expect(result.successful).toBe(true);
        expect(nock.isDone()).toBe(true);
    });

    test('already gone or already cancelled is a success without a delete', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).get('/v1/api/tasks/501').reply(404);
        expect((await api.cancelAppointment({ user: makeUser(), appointmentId: '501' })).returnMessage.message).toBe('Appointment was already removed from AgencyZoom.');
        nock(AZ).get('/v1/api/tasks/501').reply(200, task({ status: 2 }));
        expect((await api.cancelAppointment({ user: makeUser(), appointmentId: '501' })).returnMessage.message).toBe('Appointment was already cancelled.');
    });

    test('a refused delete is reported, never as success', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        nock(AZ).delete('/v1/api/tasks/501').reply(403, { error: 'Not permitted' });
        const result = await api.cancelAppointment({ user: makeUser(), appointmentId: '501' });
        expect(result.successful).toBe(false);
        expect(result.returnMessage.message).toBe('AgencyZoom did not cancel this appointment: Not permitted.');

        nock(AZ).get('/v1/api/tasks/501').reply(200, task());
        nock(AZ).delete('/v1/api/tasks/501').reply(200, { result: false, message: 'Locked' });
        expect((await api.cancelAppointment({ user: makeUser(), appointmentId: '501' })).successful).toBe(false);
    });
});

export {};