/* eslint-disable no-undef */
/**
 * ServiceTitan appointments (gate6 test connectors only).
 *   - list across tenants, mapped to App Connect's appointment object
 *   - create on the customer's most recent open job; refuse when there is none
 *   - update = reschedule and/or special instructions
 *   - cancel deletes only that appointment
 *   - production 'servicetitan' does not expose any appointment interface
 */
const nock = require('nock');

const JPM = 'https://jpm.test/jpm/v2/tenant';
const CRM = 'https://jpm.test/crm/v2/tenant';
const T1 = '111';
const T2 = '222';

function makeHelpers(options: { tenants?: string[]; licenseError?: any; resolvedTenant?: string } = {}) {
    const { tenants = [T1], licenseError = null, resolvedTenant } = options;
    return {
        getCrmBaseUrl: () => CRM,
        getTenantIds: () => tenants,
        getPlatformAdditionalInfo: () => ({ st_app_key: 'app-key' }),
        getRefreshedAuthToken: jest.fn(async () => 'token'),
        resolveTenantForCustomer: jest.fn(async () => resolvedTenant || tenants[0]),
        validateLicenseOrFail: jest.fn(async () => licenseError)
    };
}

const { createAppointmentInterfaces, withAppointments, decodeAppointmentId, getJpmBaseUrl } = require('../../src/connectors/servicetitan/appointments');

const appt = (overrides = {}) => ({
    id: 501,
    jobId: 900,
    appointmentNumber: '900-1',
    start: '2026-12-10T15:00:00Z',
    end: '2026-12-10T17:00:00Z',
    arrivalWindowStart: '2026-12-10T14:00:00Z',
    arrivalWindowEnd: '2026-12-10T16:00:00Z',
    status: 'Scheduled',
    specialInstructions: 'Gate code 1234',
    customerId: 77,
    ...overrides
});

const user = { id: 'u1' };

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());
afterAll(() => nock.enableNetConnect());

describe('helpers', () => {
    test('JPM base follows the tenant CRM base (integration host for the QA tenant)', () => {
        expect(getJpmBaseUrl({ getCrmBaseUrl: () => 'https://api-integration.servicetitan.io/crm/v2/tenant' }, '985994799'))
            .toBe('https://api-integration.servicetitan.io/jpm/v2/tenant');
    });

    test('appointment ids carry the tenant; a bare id goes to the primary tenant', () => {
        const helpers = makeHelpers({ tenants: [T1, T2] });
        expect(decodeAppointmentId(helpers, user, `${T2}_501`)).toEqual({ tenantId: T2, appointmentId: '501' });
        expect(decodeAppointmentId(helpers, user, '501')).toEqual({ tenantId: T1, appointmentId: '501' });
        // An unknown tenant prefix is not trusted.
        expect(decodeAppointmentId(helpers, user, '999_501')).toEqual({ tenantId: T1, appointmentId: '999_501' });
    });
});

describe('listAppointments', () => {
    test('maps ServiceTitan appointments with customer names, across tenants, sorted by start', async () => {
        const helpers = makeHelpers({ tenants: [T1, T2] });
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments`).query(true)
            .reply(200, { data: [appt({ id: 2, start: '2026-12-11T10:00:00Z', end: '2026-12-11T11:00:00Z' })], hasMore: false });
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T2}/appointments`).query(true)
            .reply(200, { data: [appt({ id: 1, status: 'Canceled' })], hasMore: false });
        nock('https://jpm.test').get(`/crm/v2/tenant/${T1}/customers`).query(true).reply(200, { data: [{ id: 77, name: 'Jane Doe' }] });
        nock('https://jpm.test').get(`/crm/v2/tenant/${T2}/customers`).query(true).reply(200, { data: [{ id: 77, name: 'Jane Doe' }] });

        const { appointments } = await createAppointmentInterfaces(helpers).listAppointments({ user, range: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-31T00:00:00Z' } });

        expect(appointments.map(a => a.id)).toEqual([`${T2}_1`, `${T1}_2`]);
        expect(appointments[0]).toMatchObject({
            thirdPartyAppointmentId: `${T2}_1`,
            title: 'Jane Doe – Appointment 900-1',
            participantName: 'Jane Doe',
            startTimeUtc: '2026-12-10T15:00:00.000Z',
            durationMinutes: 120,
            status: 'cancelled',
            serviceTitanStatus: 'Canceled',
            contactId: '77',
            attendees: [{ id: 77, name: 'Jane Doe', type: 'Customer' }]
        });
        expect(appointments[0].description).toContain('Gate code 1234');
        expect(appointments[0].description).toContain('ServiceTitan status: Canceled');
        expect(appointments[1].status).toBe('scheduled');
    });

    test('sends the range as startsOnOrAfter / startsBefore and follows hasMore', async () => {
        const helpers = makeHelpers();
        const seen = [];
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments`).query(q => { seen.push(q); return q.page === '1'; })
            .reply(200, { data: [appt({ id: 1 })], hasMore: true });
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments`).query(q => { seen.push(q); return q.page === '2'; })
            .reply(200, { data: [appt({ id: 2 })], hasMore: false });
        nock('https://jpm.test').get(`/crm/v2/tenant/${T1}/customers`).query(true).reply(200, { data: [] });

        const { appointments } = await createAppointmentInterfaces(helpers).listAppointments({ user, range: { startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-08T00:00:00Z' } });
        expect(appointments).toHaveLength(2);
        expect(seen[0]).toMatchObject({ startsOnOrAfter: '2026-12-01T00:00:00.000Z', startsBefore: '2026-12-08T00:00:00.000Z' });
        // No customer name available: a readable fallback, not an empty title.
        expect(appointments[0].participantName).toBe('Customer 77');
    });

    test('one failing tenant does not hide the others', async () => {
        const helpers = makeHelpers({ tenants: [T1, T2] });
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments`).query(true).reply(403, {});
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T2}/appointments`).query(true).reply(200, { data: [appt()], hasMore: false });
        nock('https://jpm.test').get(`/crm/v2/tenant/${T2}/customers`).query(true).reply(200, { data: [] });

        const { appointments } = await createAppointmentInterfaces(helpers).listAppointments({ user });
        expect(appointments.map(a => a.id)).toEqual([`${T2}_501`]);
    });

    test("uses core's calendar-date range (startDate / endDate, end inclusive)", async () => {
        const seen = [];
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments`).query(q => { seen.push(q); return true; })
            .reply(200, { data: [], hasMore: false });
        await createAppointmentInterfaces(makeHelpers()).listAppointments({ user, range: { startDate: '2026-12-01', endDate: '2026-12-07' } });
        expect(seen[0]).toMatchObject({ startsOnOrAfter: '2026-12-01T00:00:00.000Z', startsBefore: '2026-12-08T00:00:00.000Z' });
        expect(seen[0]).not.toHaveProperty('sort');
    });

    test("shows ServiceTitan's own 4xx instead of letting it become an authorization error", async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments`).query(true)
            .reply(400, { title: 'ServiceTitan.Some.ModelValidationException: Sort field is invalid.' });
        const res = await createAppointmentInterfaces(makeHelpers()).listAppointments({ user });
        expect(res.successful).toBe(false);
        expect(res.returnMessage.message).toBe('ServiceTitan could not list appointments (HTTP 400: Sort field is invalid).');
    });

    test('names the missing permission on a 403', async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments`).query(true).reply(403, {});
        const res = await createAppointmentInterfaces(makeHelpers()).listAppointments({ user });
        expect(res.returnMessage.message).toMatch(/HTTP 403.*Appointments \(read\)/);
    });

    test('a 401 still goes to core (reconnect message)', async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments`).query(true).reply(401, {});
        await expect(createAppointmentInterfaces(makeHelpers()).listAppointments({ user })).rejects.toMatchObject({ response: { status: 401 } });
    });

    test('returns the licence error without calling ServiceTitan', async () => {
        const licenseError = { successful: false, returnMessage: { message: 'No licence' } };
        const res = await createAppointmentInterfaces(makeHelpers({ licenseError })).listAppointments({ user });
        expect(res).toBe(licenseError);
    });
});

describe('createAppointment', () => {
    test("adds the appointment to the customer's most recent open job", async () => {
        const helpers = makeHelpers();
        const requestedStatuses = [];
        const jobsByStatus = {
            Scheduled: [
                { id: 2, jobNumber: 'J2', customerId: 77, jobStatus: 'Scheduled', modifiedOn: '2026-12-01T00:00:00Z' },
                // Another customer's job is never used, even if ServiceTitan returns it.
                { id: 4, jobNumber: 'OTHER', customerId: 88, jobStatus: 'Scheduled', modifiedOn: '2026-12-08T00:00:00Z' }
            ],
            InProgress: [{ id: 3, jobNumber: 'J3', customerId: 77, jobStatus: 'InProgress', modifiedOn: '2026-12-05T00:00:00Z' }]
        };
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/jobs`).query(q => q.customerId === '77').times(4)
            .reply(function (uri) {
                const status = new URL(uri, 'https://jpm.test').searchParams.get('jobStatus');
                requestedStatuses.push(status);
                return [200, { data: jobsByStatus[status] || [] }];
            });
        let body;
        nock('https://jpm.test').post(`/jpm/v2/tenant/${T1}/appointments`, b => { body = b; return true; })
            .reply(200, appt({ id: 601, jobId: 3, start: '2026-12-12T09:00:00Z', end: '2026-12-12T09:30:00Z', specialInstructions: 'Check filter' }));
        nock('https://jpm.test').get(`/crm/v2/tenant/${T1}/customers`).query(true).reply(200, { data: [{ id: 77, name: 'Jane Doe' }] });

        const res = await createAppointmentInterfaces(helpers).createAppointment({
            user,
            payload: { title: 'Check filter', startTimeUtc: '2026-12-12T09:00:00Z', durationMinutes: 30, contacts: [{ id: 77 }] }
        });

        expect(body).toEqual({
            jobId: 3,
            start: '2026-12-12T09:00:00Z',
            end: '2026-12-12T09:30:00Z',
            specialInstructions: 'Check filter'
        });
        expect(res.appointmentId).toBe(`${T1}_601`);
        expect(res.appointment).toMatchObject({ id: `${T1}_601`, durationMinutes: 30, participantName: 'Jane Doe' });
        expect(res.returnMessage.message).toContain('J3');
        expect(requestedStatuses.sort()).toEqual(['Dispatched', 'Hold', 'InProgress', 'Scheduled']);
    });

    test('uses the first participant that has an open job', async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/jobs`).query(q => q.customerId === '55').times(4)
            .reply(200, { data: [] });
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/jobs`).query(q => q.customerId === '77').times(4)
            .reply(200, { data: [{ id: 9, jobNumber: 'J9', customerId: 77, jobStatus: 'Scheduled', modifiedOn: '2026-12-01T00:00:00Z' }] });
        let body;
        nock('https://jpm.test').post(`/jpm/v2/tenant/${T1}/appointments`, b => { body = b; return true; }).reply(200, appt({ id: 610, jobId: 9 }));
        nock('https://jpm.test').get(`/crm/v2/tenant/${T1}/customers`).query(true).reply(200, { data: [{ id: 77, name: 'Jane Doe' }] });

        const res = await createAppointmentInterfaces(makeHelpers()).createAppointment({
            user, payload: { title: 'Visit', startTimeUtc: '2026-12-12T09:00:00Z', durationMinutes: 30, contacts: [{ id: '55' }, { id: '77' }, { id: '55' }] }
        });
        expect(body.jobId).toBe(9);
        expect(res.appointmentId).toBe(`${T1}_610`);
        expect(res.returnMessage.message).toContain('J9');
    });

    test('one failing status lookup does not hide the others', async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/jobs`).query(q => q.jobStatus === 'Hold').reply(400, { title: 'bad status' });
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/jobs`).query(q => q.jobStatus !== 'Hold').times(3)
            .reply(200, { data: [{ id: 3, jobNumber: 'J3', customerId: 77, jobStatus: 'Scheduled', modifiedOn: '2026-12-01T00:00:00Z' }] });
        nock('https://jpm.test').post(`/jpm/v2/tenant/${T1}/appointments`).reply(200, appt({ id: 620, jobId: 3 }));
        nock('https://jpm.test').get(`/crm/v2/tenant/${T1}/customers`).query(true).reply(200, { data: [] });

        const res = await createAppointmentInterfaces(makeHelpers()).createAppointment({
            user, payload: { title: 'Visit', startTimeUtc: '2026-12-12T09:00:00Z', contacts: [77] }
        });
        expect(res.appointmentId).toBe(`${T1}_620`);
    });

    test('refuses with a clear message when the customer has no open job', async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/jobs`).query(true).times(4)
            .reply(200, { data: [] });
        const res = await createAppointmentInterfaces(makeHelpers()).createAppointment({
            user, payload: { startTimeUtc: '2026-12-12T09:00:00Z', durationMinutes: 30, contacts: ['77'] }
        });
        expect(res.successful).toBe(false);
        expect(res.returnMessage.message).toMatch(/no open job/i);
    });

    test('says the jobs could not be read (not "no open job") when ServiceTitan refuses every lookup', async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/jobs`).query(true).times(4)
            .reply(403, { title: 'Forbidden' });
        const res = await createAppointmentInterfaces(makeHelpers()).createAppointment({
            user, payload: { startTimeUtc: '2026-12-12T09:00:00Z', durationMinutes: 30, contacts: ['77'] }
        });
        expect(res.successful).toBe(false);
        expect(res.returnMessage.message).toMatch(/Could not read jobs from ServiceTitan \(HTTP 403\)/);
        expect(res.returnMessage.message).toMatch(/Jobs \(read\)/);
    });

    test("shows ServiceTitan's validation reason when it rejects the appointment", async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/jobs`).query(true).times(4)
            .reply(200, { data: [{ id: 3, jobNumber: 'J3', customerId: 77, jobStatus: 'Scheduled', modifiedOn: '2026-12-01T00:00:00Z' }] });
        nock('https://jpm.test').post(`/jpm/v2/tenant/${T1}/appointments`).reply(400, {
            title: 'ServiceTitan.JobAppointments.Services.Exceptions.ModelValidationException: PlanStart is invalid; PlanEnd is invalid.',
            status: 400
        });
        const res = await createAppointmentInterfaces(makeHelpers()).createAppointment({
            user, payload: { startTimeUtc: '2026-12-12T09:00:00Z', durationMinutes: 60, contacts: ['77'] }
        });
        expect(res.successful).toBe(false);
        expect(res.returnMessage.message).toBe('ServiceTitan did not accept this appointment: PlanStart is invalid; PlanEnd is invalid. Try another time, or check job J3 in ServiceTitan.');
    });

    test('needs a customer and a start time', async () => {
        const api = createAppointmentInterfaces(makeHelpers());
        expect((await api.createAppointment({ user, payload: { startTimeUtc: '2026-12-12T09:00:00Z' } })).successful).toBe(false);
        expect((await api.createAppointment({ user, payload: { contacts: [77] } })).successful).toBe(false);
    });

    test("uses the customer's tenant in a multi-tenant account", async () => {
        const helpers = makeHelpers({ tenants: [T1, T2], resolvedTenant: T2 });
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T2}/jobs`).query(true).times(4)
            .reply(200, { data: [{ id: 5, customerId: 77, jobStatus: 'Scheduled', modifiedOn: '2026-12-01T00:00:00Z' }] });
        nock('https://jpm.test').post(`/jpm/v2/tenant/${T2}/appointments`).reply(200, appt({ id: 700 }));
        nock('https://jpm.test').get(`/crm/v2/tenant/${T2}/customers`).query(true).reply(200, { data: [] });
        const res = await createAppointmentInterfaces(helpers).createAppointment({
            user, payload: { startTimeUtc: '2026-12-12T09:00:00Z', contacts: [77] }
        });
        expect(res.appointmentId).toBe(`${T2}_700`);
    });
});

describe('updateAppointment', () => {
    test('reschedules, keeping the arrival window in the same place relative to the start', async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments/501`).reply(200, appt());
        let rescheduleBody;
        nock('https://jpm.test').patch(`/jpm/v2/tenant/${T1}/appointments/501/reschedule`, b => { rescheduleBody = b; return true; }).reply(200, {});
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments/501`).reply(200, appt({ start: '2026-12-11T15:00:00Z', end: '2026-12-11T16:00:00Z' }));
        nock('https://jpm.test').get(`/crm/v2/tenant/${T1}/customers`).query(true).reply(200, { data: [] });

        const res = await createAppointmentInterfaces(makeHelpers()).updateAppointment({
            user, appointmentId: `${T1}_501`, patchBody: { startTimeUtc: '2026-12-11T15:00:00Z', durationMinutes: 60 }
        });
        expect(rescheduleBody).toEqual({
            start: '2026-12-11T15:00:00Z',
            end: '2026-12-11T16:00:00Z',
            arrivalWindowStart: '2026-12-11T14:00:00Z',
            arrivalWindowEnd: '2026-12-11T16:00:00Z'
        });
        expect(res.appointment.startTimeUtc).toBe('2026-12-11T15:00:00.000Z');
    });

    test('updates only the special instructions when the time is unchanged', async () => {
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments/501`).reply(200, appt());
        let instructionsBody;
        nock('https://jpm.test').put(`/jpm/v2/tenant/${T1}/appointments/501/special-instructions`, b => { instructionsBody = b; return true; }).reply(200, {});
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments/501`).reply(200, appt({ specialInstructions: 'Dog in yard' }));
        nock('https://jpm.test').get(`/crm/v2/tenant/${T1}/customers`).query(true).reply(200, { data: [] });

        const res = await createAppointmentInterfaces(makeHelpers()).updateAppointment({
            user, appointmentId: `${T1}_501`, patchBody: { startTimeUtc: '2026-12-10T15:00:00Z', durationMinutes: 120, summary: 'Dog in yard' }
        });
        expect(instructionsBody).toEqual({ specialInstructions: 'Dog in yard' });
        expect(res.appointment.description).toContain('Dog in yard');
        // No reschedule call was made (nock would have thrown on an unmatched request).
    });
});

describe('confirm, refresh and cancel', () => {
    test('confirm marks the appointment confirmed and returns it', async () => {
        nock('https://jpm.test').put(`/jpm/v2/tenant/${T1}/appointments/501/confirmation`).reply(200, {});
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T1}/appointments/501`).reply(200, appt({ isConfirmed: true }));
        nock('https://jpm.test').get(`/crm/v2/tenant/${T1}/customers`).query(true).reply(200, { data: [] });
        const res = await createAppointmentInterfaces(makeHelpers()).confirmAppointment({ user, appointmentId: `${T1}_501` });
        expect(res.successful).toBe(true);
        expect(res.appointment.status).toBe('confirmed');
    });

    test('refresh reads the appointment from its tenant', async () => {
        const helpers = makeHelpers({ tenants: [T1, T2] });
        nock('https://jpm.test').get(`/jpm/v2/tenant/${T2}/appointments/501`).reply(200, appt());
        nock('https://jpm.test').get(`/crm/v2/tenant/${T2}/customers`).query(true).reply(200, { data: [{ id: 77, name: 'Jane Doe' }] });
        const res = await createAppointmentInterfaces(helpers).refreshAppointment({ user, appointmentId: `${T2}_501` });
        expect(res.appointment).toMatchObject({ id: `${T2}_501`, participantName: 'Jane Doe' });
    });

    test('cancel deletes only that appointment', async () => {
        const del = nock('https://jpm.test').delete(`/jpm/v2/tenant/${T1}/appointments/501`).reply(200, {});
        const res = await createAppointmentInterfaces(makeHelpers()).cancelAppointment({ user, appointmentId: `${T1}_501` });
        expect(del.isDone()).toBe(true);
        expect(res.successful).toBe(true);
    });

    test("cancel explains when ServiceTitan refuses (e.g. the job's only appointment)", async () => {
        nock('https://jpm.test').delete(`/jpm/v2/tenant/${T1}/appointments/501`).reply(400, { title: 'Job must have at least one appointment' });
        const res = await createAppointmentInterfaces(makeHelpers()).cancelAppointment({ user, appointmentId: `${T1}_501` });
        expect(res.successful).toBe(false);
        expect(res.returnMessage.message).toContain('Job must have at least one appointment');
    });
});

describe('registration', () => {
    test('production ServiceTitan has no appointment interfaces; the wrapped test connector has all six', () => {
        const serviceTitan = require('../../src/connectors/servicetitan');
        const names = ['listAppointments', 'createAppointment', 'updateAppointment', 'refreshAppointment', 'confirmAppointment', 'cancelAppointment'];
        for (const name of names) {
            expect(serviceTitan[name]).toBeUndefined();
        }
        const wrapped = withAppointments(serviceTitan);
        for (const name of names) {
            expect(typeof wrapped[name]).toBe('function');
        }
        // The rest of the connector is unchanged.
        expect(wrapped.findContact).toBe(serviceTitan.findContact);
        expect(wrapped.createCallLog).toBe(serviceTitan.createCallLog);
    });

    test("the connector's helpers resolve the user's tenant and app key", async () => {
        const { appointmentHelpers } = require('../../src/connectors/servicetitan');
        const stUser = { dataValues: { platformAdditionalInfo: { tenant: 985994799, st_app_key: 'key-1' } } };
        expect(appointmentHelpers.getTenantIds(stUser)).toEqual(['985994799']);
        expect(appointmentHelpers.getPlatformAdditionalInfo(stUser).st_app_key).toBe('key-1');
        await expect(appointmentHelpers.resolveTenantForCustomer({ user: stUser, customerId: '77' })).resolves.toBe('985994799');
        expect(appointmentHelpers.getTenantIds({ dataValues: { platformAdditionalInfo: {} } })).toEqual([]);
        // The integration tenant's JPM calls go to the integration host.
        expect(getJpmBaseUrl(appointmentHelpers, '985994799')).toBe('https://api-integration.servicetitan.io/jpm/v2/tenant');
    });
});

export {};
