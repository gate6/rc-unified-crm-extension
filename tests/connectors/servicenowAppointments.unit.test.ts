/* eslint-disable no-undef */
/**
 * ServiceNow appointments (gate6 test connector only), on sn_customerservice_appointment.
 *   - list in the requested UTC window, mapped to App Connect's appointment object
 *   - create on the contact's most recent open case; refuse when there is none
 *   - update = start/duration, subject and notes; the /status route's { status } is honoured
 *   - confirm = "[Confirmed] " subject prefix; cancel = delete the record, or a "[Cancelled] "
 *     prefix where delete is not allowed (State is read-only via the API)
 *   - production 'servicenow' does not expose any appointment interface
 */
const nock = require('nock');

const HOST = 'https://sn.test';
const APPT_PATH = '/api/now/table/sn_customerservice_appointment';
const CASE_PATH = '/api/now/table/sn_customerservice_case';
const C1 = 'a'.repeat(32);
const C2 = 'b'.repeat(32);
const CASE_ID = 'c'.repeat(32);
const APPT_ID = 'd'.repeat(32);

const { createAppointmentInterfaces, withAppointments, mapAppointment, contactIds, textToHtml, htmlToText, notesFromClient, parseRange } = require('../../src/connectors/servicenow/appointments');

function makeHelpers(options: { licenseError?: any } = {}) {
    return { validateLicenseOrFail: jest.fn(async () => options.licenseError ?? null) };
}

const user = { dataValues: { hostname: 'sn.test' } };
const authHeader = 'Bearer token';

// A record as the Table API returns it with sysparm_display_value=all.
const field = (value: any, display_value: any = value) => ({ value, display_value });
const record = (overrides: Record<string, any> = {}) => ({
    sys_id: field(APPT_ID),
    number: field('APPT0001001'),
    subject: field('Site visit'),
    message: field('Gate code 1234<br>Ring twice'),
    start: field('2026-12-15 15:00:00', '2026-12-15 07:00:00'),
    end: field('2026-12-15 16:30:00', '2026-12-15 08:30:00'),
    state: field('ready', 'Ready'),
    task: field(CASE_ID, 'CS0001014'),
    to_users: field(C1, 'Jane Doe'),
    ...overrides
});

beforeAll(() => nock.disableNetConnect());
afterEach(() => nock.cleanAll());
afterAll(() => nock.enableNetConnect());

describe('helpers', () => {
    test('maps a ServiceNow appointment (UTC values, case, contacts, notes)', () => {
        expect(mapAppointment(record())).toEqual({
            id: APPT_ID,
            thirdPartyAppointmentId: APPT_ID,
            title: 'Site visit',
            description: 'Gate code 1234\nRing twice\nServiceNow case: CS0001014',
            notes: 'Gate code 1234\nRing twice',
            participantName: 'Jane Doe',
            startTimeUtc: '2026-12-15T15:00:00.000Z',
            durationMinutes: 90,
            status: 'scheduled',
            serviceNowState: 'Ready',
            appointmentNumber: 'APPT0001001',
            caseId: CASE_ID,
            caseNumber: 'CS0001014',
            contactId: C1,
            attendees: [{ id: C1, name: 'Jane Doe', type: 'Contact' }]
        });
    });

    test('status: cancelled state, confirmed subject prefix, otherwise scheduled', () => {
        expect(mapAppointment(record({ state: field('cancelled', 'Cancelled') })).status).toBe('cancelled');
        const confirmed = mapAppointment(record({ subject: field('[Confirmed] Site visit') }));
        expect(confirmed.status).toBe('confirmed');
        expect(confirmed.title).toBe('Site visit');
        // No subject: the title falls back to the contact and number.
        expect(mapAppointment(record({ subject: field('') })).title).toBe('Jane Doe – Appointment APPT0001001');
    });

    test('contact ids: sys_ids only, in order, without duplicates', () => {
        expect(contactIds({ contacts: [{ id: C2 }, C1, { id: C2 }, { id: '42' }] })).toEqual([C2, C1]);
        expect(contactIds({ contactId: C1 })).toEqual([C1]);
        expect(contactIds({})).toEqual([]);
    });

    test('list range: object, JSON string or named filter', () => {
        expect(parseRange({ startDate: '2026-12-01', endDate: '2026-12-31' })).toEqual({ startDate: '2026-12-01', endDate: '2026-12-31' });
        expect(parseRange('{"startDate":"2026-12-01","endDate":"2026-12-31"}')).toEqual({ startDate: '2026-12-01', endDate: '2026-12-31' });
        const today = new Date().toISOString().slice(0, 10);
        expect(parseRange('today')).toEqual({ startDate: today, endDate: today });
        expect(parseRange('upcoming').startDate).toBe(today);
        expect(parseRange('{broken')).toBeNull();
        expect(parseRange('weird')).toBeNull();
        expect(parseRange(undefined)).toBeNull();
    });

    test('notes from App Connect lose the display-only case line', () => {
        expect(notesFromClient('twst\nServiceNow case: CS0001016')).toBe('twst');
        expect(notesFromClient('a\nServiceNow case: CS1\nServiceNow case: CS1\n')).toBe('a');
        expect(notesFromClient('ServiceNow case is pending')).toBe('ServiceNow case is pending');
        expect(notesFromClient(undefined)).toBeUndefined();
    });

    test('notes round-trip through the HTML message field', () => {
        const text = 'Line 1 <b>&\nLine 2';
        expect(textToHtml(text)).toBe('Line 1 &lt;b&gt;&amp;<br>Line 2');
        expect(htmlToText(textToHtml(text))).toBe(text);
    });
});

describe('listAppointments', () => {
    test('returns appointments inside the requested UTC window, sorted by start', async () => {
        let query: any;
        nock(HOST).get(APPT_PATH).query(q => { query = q; return true; }).reply(200, {
            result: [
                record({ sys_id: field('2'.repeat(32)), start: field('2026-12-20 10:00:00'), end: field('2026-12-20 11:00:00') }),
                record({ sys_id: field('1'.repeat(32)), start: field('2026-12-12 09:00:00'), end: field('2026-12-12 10:00:00') }),
                // Inside the widened query, outside the requested window: filtered out.
                record({ sys_id: field('3'.repeat(32)), start: field('2026-12-31 23:30:00'), end: field('2027-01-01 00:30:00') })
            ]
        });

        const { appointments } = await createAppointmentInterfaces(makeHelpers())
            .listAppointments({ user, authHeader, range: { startDate: '2026-12-11', endDate: '2026-12-30' } });

        expect(appointments.map(a => a.id)).toEqual(['1'.repeat(32), '2'.repeat(32)]);
        // Widened by a day each side; the end date is inclusive.
        expect(query.sysparm_query).toBe('start>=2026-12-10 00:00:00^start<2027-01-01 00:00:00^ORDERBYstart');
        expect(query.sysparm_display_value).toBe('all');
    });

    test('leaves out cancelled appointments ("[Cancelled] " subject or ServiceNow State)', async () => {
        nock(HOST).get(APPT_PATH).query(true).reply(200, {
            result: [
                record({ sys_id: field('1'.repeat(32)) }),
                record({ sys_id: field('2'.repeat(32)), subject: field('[Cancelled] Site visit') }),
                record({ sys_id: field('3'.repeat(32)), state: field('cancelled', 'Cancelled') }),
                record({ sys_id: field('4'.repeat(32)), subject: field('[Confirmed] Site visit') })
            ]
        });
        const { appointments } = await createAppointmentInterfaces(makeHelpers())
            .listAppointments({ user, authHeader, range: { startDate: '2026-12-01', endDate: '2026-12-31' } });
        expect(appointments.map(a => [a.id, a.status])).toEqual([['1'.repeat(32), 'scheduled'], ['4'.repeat(32), 'confirmed']]);
    });

    test('pages with sysparm_offset until a short page', async () => {
        const full = Array.from({ length: 200 }, (_, i) => record({ sys_id: field(String(i).padStart(32, '0')) }));
        nock(HOST).get(APPT_PATH).query(q => q.sysparm_offset === '0').reply(200, { result: full });
        nock(HOST).get(APPT_PATH).query(q => q.sysparm_offset === '200').reply(200, { result: [record()] });

        const { appointments } = await createAppointmentInterfaces(makeHelpers())
            .listAppointments({ user, authHeader, range: { startDate: '2026-12-01', endDate: '2026-12-31' } });
        expect(appointments).toHaveLength(201);
    });

    test("shows ServiceNow's own 4xx instead of letting it become an authorization error", async () => {
        nock(HOST).get(APPT_PATH).query(true).reply(400, { error: { message: 'Invalid table sn_customerservice_appointment', detail: null } });
        const result = await createAppointmentInterfaces(makeHelpers()).listAppointments({ user, authHeader, range: {} });
        expect(result.successful).toBe(false);
        expect(result.returnMessage.message).toContain('HTTP 400: Invalid table sn_customerservice_appointment');
        expect(result.returnMessage.message).toContain('read access to Customer Service appointments');
    });

    test('a 401 still goes to core (reconnect message)', async () => {
        nock(HOST).get(APPT_PATH).query(true).reply(401, { error: { message: 'User Not Authenticated' } });
        await expect(createAppointmentInterfaces(makeHelpers()).listAppointments({ user, authHeader, range: {} }))
            .rejects.toMatchObject({ response: { status: 401 } });
    });

    test('returns the licence error without calling ServiceNow', async () => {
        const licenseError = { successful: false, returnMessage: { message: 'No licence' } };
        const result = await createAppointmentInterfaces(makeHelpers({ licenseError })).listAppointments({ user, authHeader, range: {} });
        expect(result).toBe(licenseError);
    });
});

describe('createAppointment', () => {
    const payload = { title: 'Site visit', summary: 'Gate code 1234\nRing twice', startTimeUtc: '2026-12-15T15:00:00.000Z', durationMinutes: 90, contacts: [{ id: C1, name: 'Jane Doe' }] };

    test("adds the appointment to the contact's most recent open case", async () => {
        let caseQuery: any;
        let posted: any;
        nock(HOST).get(CASE_PATH).query(q => { caseQuery = q; return true; })
            .reply(200, { result: [{ sys_id: CASE_ID, number: 'CS0001014', contact: C1 }] });
        nock(HOST).post(APPT_PATH, body => { posted = body; return true; }).query(true).reply(201, { result: record() });

        const result = await createAppointmentInterfaces(makeHelpers()).createAppointment({ user, authHeader, payload });

        expect(caseQuery.sysparm_query).toBe(`active=true^contact=${C1}^ORDERBYDESCsys_updated_on`);
        expect(posted).toEqual({
            task: CASE_ID,
            type: 'appointment',
            state: 'ready',
            subject: 'Site visit',
            start: '2026-12-15 15:00:00',
            end: '2026-12-15 16:30:00',
            to_users: C1,
            message: 'Gate code 1234<br>Ring twice'
        });
        expect(result.appointmentId).toBe(APPT_ID);
        expect(result.appointment.caseNumber).toBe('CS0001014');
        expect(result.returnMessage.message).toBe('Appointment added to case CS0001014.');
    });

    test('uses the first participant that has an open case; all participants are invitees', async () => {
        let posted: any;
        nock(HOST).get(CASE_PATH).query(q => String(q.sysparm_query).includes(C2)).reply(200, { result: [] });
        nock(HOST).get(CASE_PATH).query(q => String(q.sysparm_query).includes(C1))
            .reply(200, { result: [{ sys_id: CASE_ID, number: 'CS0001014', contact: C1 }] });
        nock(HOST).post(APPT_PATH, body => { posted = body; return true; }).query(true).reply(201, { result: record() });

        await createAppointmentInterfaces(makeHelpers()).createAppointment({ user, authHeader, payload: { ...payload, contacts: [{ id: C2 }, { id: C1 }] } });
        expect(posted.task).toBe(CASE_ID);
        expect(posted.to_users).toBe(`${C2},${C1}`);
    });

    test("never uses a case that belongs to another contact", async () => {
        nock(HOST).get(CASE_PATH).query(true).reply(200, { result: [{ sys_id: CASE_ID, number: 'CS0001014', contact: C2 }] });
        const result = await createAppointmentInterfaces(makeHelpers()).createAppointment({ user, authHeader, payload });
        expect(result.successful).toBe(false);
        expect(result.returnMessage.message).toBe('This contact has no open case in ServiceNow. Open a case in ServiceNow first, then add the appointment.');
    });

    test('refuses with a clear message when no participant has an open case', async () => {
        nock(HOST).get(CASE_PATH).query(true).times(2).reply(200, { result: [] });
        const result = await createAppointmentInterfaces(makeHelpers()).createAppointment({ user, authHeader, payload: { ...payload, contacts: [{ id: C1 }, { id: C2 }] } });
        expect(result.returnMessage.message).toBe('None of these contacts has an open case in ServiceNow. Open a case in ServiceNow first, then add the appointment.');
    });

    test('says the cases could not be read (not "no open case") when ServiceNow refuses every lookup', async () => {
        nock(HOST).get(CASE_PATH).query(true).reply(403, { error: { message: 'Operation Failed', detail: 'ACL Exception Read Failed' } });
        const result = await createAppointmentInterfaces(makeHelpers()).createAppointment({ user, authHeader, payload });
        expect(result.returnMessage.message).toBe('Could not read cases from ServiceNow (HTTP 403: Operation Failed: ACL Exception Read Failed). The ServiceNow user needs read access to Customer Service cases.');
        expect(result.returnMessage.messageType).toBe('danger');
    });

    test("shows ServiceNow's reason when it rejects the appointment", async () => {
        nock(HOST).get(CASE_PATH).query(true).reply(200, { result: [{ sys_id: CASE_ID, number: 'CS0001014', contact: C1 }] });
        nock(HOST).post(APPT_PATH).query(true).reply(403, { error: { message: 'Operation Failed', detail: 'ACL Exception Insert Failed' } });
        const result = await createAppointmentInterfaces(makeHelpers()).createAppointment({ user, authHeader, payload });
        expect(result.returnMessage.message).toBe('ServiceNow did not accept this appointment: Operation Failed: ACL Exception Insert Failed. Check case CS0001014 in ServiceNow.');
    });

    test('needs a contact and a start time', async () => {
        const interfaces = createAppointmentInterfaces(makeHelpers());
        expect((await interfaces.createAppointment({ user, authHeader, payload: { ...payload, contacts: [] } })).returnMessage.message)
            .toBe('Please add the ServiceNow contact this appointment is for.');
        expect((await interfaces.createAppointment({ user, authHeader, payload: { ...payload, startTimeUtc: undefined } })).returnMessage.message)
            .toBe('Please choose a start time for the appointment.');
    });
});

describe('updateAppointment', () => {
    test('reschedules: new start and duration go in as UTC', async () => {
        let patched: any;
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patched = body; return true; }).query(true)
            .reply(200, { result: record({ start: field('2026-12-16 15:00:00'), end: field('2026-12-16 16:00:00') }) });

        const { appointment } = await createAppointmentInterfaces(makeHelpers())
            .updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { startTimeUtc: '2026-12-16T15:00:00.000Z', durationMinutes: 60 } });

        expect(patched).toEqual({ start: '2026-12-16 15:00:00', end: '2026-12-16 16:00:00' });
        expect(appointment.startTimeUtc).toBe('2026-12-16T15:00:00.000Z');
        expect(appointment.durationMinutes).toBe(60);
    });

    test('a duration change alone keeps the start', async () => {
        let patched: any;
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patched = body; return true; }).query(true).reply(200, { result: record() });
        await createAppointmentInterfaces(makeHelpers()).updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { durationMinutes: 30 } });
        expect(patched).toEqual({ end: '2026-12-15 15:30:00' });
    });

    test('updates subject and notes; a confirmed appointment keeps its prefix', async () => {
        let patched: any;
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record({ subject: field('[Confirmed] Site visit') }) });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patched = body; return true; }).query(true).reply(200, { result: record() });
        await createAppointmentInterfaces(makeHelpers())
            .updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { title: 'Follow-up visit', summary: 'New notes' } });
        expect(patched).toEqual({ subject: '[Confirmed] Follow-up visit', message: 'New notes' });
    });

    test('the description sent back unchanged (with its "ServiceNow case:" line) is not a change', async () => {
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        const shown = mapAppointment(record()).description;
        expect(shown).toBe('Gate code 1234\nRing twice\nServiceNow case: CS0001014');
        await createAppointmentInterfaces(makeHelpers())
            .updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { summary: shown } });
        expect(nock.pendingMocks()).toEqual([]);
    });

    test('edited notes are saved without the display-only "ServiceNow case:" line', async () => {
        let patched: any;
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patched = body; return true; }).query(true).reply(200, { result: record() });
        await createAppointmentInterfaces(makeHelpers())
            .updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { description: 'line one\r\nline two\nServiceNow case: CS0001014\n' } });
        expect(patched).toEqual({ message: 'line one<br>line two' });
    });

    test('nothing changed: no PATCH is sent', async () => {
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        const { appointment } = await createAppointmentInterfaces(makeHelpers())
            .updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { title: 'Site visit', summary: 'Gate code 1234\nRing twice', startTimeUtc: '2026-12-15T15:00:00Z', durationMinutes: 90 } });
        expect(appointment.id).toBe(APPT_ID);
        expect(nock.pendingMocks()).toEqual([]);
    });

    test("the /status route's status=cancelled cancels, status=scheduled un-confirms", async () => {
        let patched: any;
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, { state: 'cancelled' }).query(true).reply(200, { result: record({ state: field('cancelled') }) });
        const cancelled = await createAppointmentInterfaces(makeHelpers()).updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { status: 'cancelled' } });
        expect(cancelled.successful).toBe(true);
        expect(nock.pendingMocks()).toEqual([]);

        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record({ subject: field('[Confirmed] Site visit') }) });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patched = body; return true; }).query(true).reply(200, { result: record() });
        await createAppointmentInterfaces(makeHelpers()).updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { status: 'scheduled' } });
        // State is read-only through the API, so only the subject prefix is touched.
        expect(patched).toEqual({ subject: 'Site visit' });
    });

    test('a deleted appointment gives a clear message', async () => {
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(404, { error: { message: 'No Record found' } });
        const result = await createAppointmentInterfaces(makeHelpers()).updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { title: 'x' } });
        expect(result.returnMessage.message).toBe('This appointment no longer exists in ServiceNow.');
    });
});

describe('confirm, refresh and cancel', () => {
    test('confirm prefixes the subject and returns the confirmed appointment', async () => {
        let patched: any;
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patched = body; return true; }).query(true)
            .reply(200, { result: record({ subject: field('[Confirmed] Site visit') }) });
        const result = await createAppointmentInterfaces(makeHelpers()).confirmAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(patched).toEqual({ subject: '[Confirmed] Site visit' });
        expect(result.successful).toBe(true);
        expect(result.appointment.status).toBe('confirmed');
    });

    test('confirming twice does not add a second prefix; a cancelled appointment is refused', async () => {
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record({ subject: field('[Confirmed] Site visit') }) });
        const again = await createAppointmentInterfaces(makeHelpers()).confirmAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(again.appointment.status).toBe('confirmed');
        expect(nock.pendingMocks()).toEqual([]);

        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record({ state: field('cancelled') }) });
        const refused = await createAppointmentInterfaces(makeHelpers()).confirmAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(refused.successful).toBe(false);
    });

    test('refresh reads the appointment', async () => {
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        const { appointment } = await createAppointmentInterfaces(makeHelpers()).refreshAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(appointment.title).toBe('Site visit');
    });

    const CANCEL_MESSAGE = 'Appointment cancelled in ServiceNow. It stays on the case.';

    test('cancel sets State to Cancelled and keeps the record (never DELETE)', async () => {
        const patches: any[] = [];
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patches.push(body); return true; }).query(true)
            .reply(200, { result: record({ state: field('cancelled', 'Cancelled') }) });
        const result = await createAppointmentInterfaces(makeHelpers()).cancelAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(patches).toEqual([{ state: 'cancelled' }]);
        expect(result.successful).toBe(true);
        expect(result.appointment.status).toBe('cancelled');
        expect(result.appointment.title).toBe('Site visit');
        expect(result.returnMessage.message).toBe(CANCEL_MESSAGE);
        expect(nock.pendingMocks()).toEqual([]);
    });

    test('State ignored (200 but unchanged, read-only as on dev394876): marks the subject "[Cancelled] ", replacing "[Confirmed] "', async () => {
        const patches: any[] = [];
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record({ subject: field('[Confirmed] Site visit') }) });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patches.push(body); return true; }).query(true)
            .reply(200, { result: record({ subject: field('[Confirmed] Site visit') }) });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patches.push(body); return true; }).query(true)
            .reply(200, { result: record({ subject: field('[Cancelled] Site visit') }) });
        const result = await createAppointmentInterfaces(makeHelpers()).cancelAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(patches).toEqual([{ state: 'cancelled' }, { subject: '[Cancelled] Site visit' }]);
        expect(result.successful).toBe(true);
        expect(result.appointment.status).toBe('cancelled');
        expect(result.appointment.title).toBe('Site visit');
        expect(result.returnMessage.message).toBe(CANCEL_MESSAGE);
    });

    test.each([403, 400])('State change refused (%i): falls back to the "[Cancelled] " prefix', async (status) => {
        const patches: any[] = [];
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patches.push(body); return true; }).query(true)
            .reply(status, { error: { message: 'Operation Failed', detail: 'ACL Exception Update Failed' } });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patches.push(body); return true; }).query(true)
            .reply(200, { result: record({ subject: field('[Cancelled] Site visit') }) });
        const result = await createAppointmentInterfaces(makeHelpers()).cancelAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(patches).toEqual([{ state: 'cancelled' }, { subject: '[Cancelled] Site visit' }]);
        expect(result.successful).toBe(true);
        expect(result.returnMessage.message).toBe(CANCEL_MESSAGE);
    });

    test('never reports a cancel that ServiceNow did not store', async () => {
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        const result = await createAppointmentInterfaces(makeHelpers()).cancelAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(result.successful).toBe(false);
        expect(result.returnMessage.message).toBe('ServiceNow did not save the cancellation. Please cancel the appointment in ServiceNow.');
    });

    test('already cancelled (prefix or ServiceNow State) or already gone is not an error', async () => {
        const interfaces = createAppointmentInterfaces(makeHelpers());
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record({ subject: field('[Cancelled] Site visit') }) });
        expect((await interfaces.cancelAppointment({ user, authHeader, appointmentId: APPT_ID })).returnMessage.message).toBe('Appointment was already cancelled.');
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record({ state: field('cancelled') }) });
        expect((await interfaces.cancelAppointment({ user, authHeader, appointmentId: APPT_ID })).returnMessage.message).toBe('Appointment was already cancelled.');
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(404, { error: { message: 'No Record found' } });
        const gone = await interfaces.cancelAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(gone.successful).toBe(true);
        expect(gone.returnMessage.message).toBe('Appointment was already removed from ServiceNow.');
        expect(nock.pendingMocks()).toEqual([]);
    });

    test('a cancelled appointment cannot be confirmed; an edit keeps the "[Cancelled] " prefix', async () => {
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record({ subject: field('[Cancelled] Site visit') }) });
        const refused = await createAppointmentInterfaces(makeHelpers()).confirmAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(refused.successful).toBe(false);

        let patched: any;
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record({ subject: field('[Cancelled] Site visit') }) });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`, body => { patched = body; return true; }).query(true).reply(200, { result: record() });
        await createAppointmentInterfaces(makeHelpers()).updateAppointment({ user, authHeader, appointmentId: APPT_ID, patchBody: { title: 'Other visit' } });
        expect(patched).toEqual({ subject: '[Cancelled] Other visit' });
    });

    test('cancel explains other ServiceNow refusals', async () => {
        nock(HOST).get(`${APPT_PATH}/${APPT_ID}`).query(true).reply(200, { result: record() });
        nock(HOST).patch(`${APPT_PATH}/${APPT_ID}`).query(true).reply(409, { error: { message: 'Bad request', detail: 'Invalid' } });
        const result = await createAppointmentInterfaces(makeHelpers()).cancelAppointment({ user, authHeader, appointmentId: APPT_ID });
        expect(result.successful).toBe(false);
        expect(result.returnMessage.message).toBe('ServiceNow did not cancel this appointment: Bad request: Invalid.');
    });
});

describe('registration', () => {
    test('production ServiceNow has no appointment interfaces; the wrapped test connector has all six', () => {
        const servicenow = require('../../src/connectors/servicenow');
        const names = ['listAppointments', 'createAppointment', 'updateAppointment', 'refreshAppointment', 'confirmAppointment', 'cancelAppointment'];
        for (const name of names) {
            expect(servicenow[name]).toBeUndefined();
        }
        const wrapped = withAppointments(servicenow);
        for (const name of names) {
            expect(typeof wrapped[name]).toBe('function');
        }
        // The rest of the connector is unchanged.
        expect(wrapped.findContact).toBe(servicenow.findContact);
        expect(wrapped.createCallLog).toBe(servicenow.createCallLog);
        expect(typeof servicenow.appointmentHelpers.validateLicenseOrFail).toBe('function');
    });
});

export {};
