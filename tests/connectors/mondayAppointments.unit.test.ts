/* eslint-disable no-undef */
/**
 * Monday appointments (gate6 test connectors only), stored as items on a
 * "RingCentral Appointments" board.
 *   - the board comes from the appointmentBoardId setting, the stored id, or by name; it is
 *     created (with its columns) on the first create only
 *   - list = active items on that board in the requested UTC window
 *   - update = change_multiple_column_values; confirm = "Confirmed" status text
 *   - cancel = archive_item; an item on another board is never touched
 *   - production 'monday' does not expose any appointment interface
 *
 * Monday's GraphQL client (mondayRequest) is replaced by a fake that answers by operation.
 */
const { createAppointmentInterfaces, withAppointments, mapAppointment, contactsFrom, columnValues, parseRange, clearColumnCache, BOARD_NAME } = require('../../src/connectors/monday/appointments');

const BOARD = '900';
const COLS = { start: 'date_1', duration: 'numbers_1', status: 'text_1', contact: 'text_2', contactId: 'text_3', notes: 'long_text_1' };
const BOARD_COLUMNS = [
    { id: 'name', title: 'Name', type: 'name' },
    { id: COLS.start, title: 'Start', type: 'date' },
    { id: COLS.duration, title: 'Duration (min)', type: 'numbers' },
    { id: COLS.status, title: 'Appointment Status', type: 'text' },
    { id: COLS.contact, title: 'Contact', type: 'text' },
    { id: COLS.contactId, title: 'Contact ID', type: 'text' },
    { id: COLS.notes, title: 'Notes', type: 'long_text' }
];

const item = (overrides: Record<string, any> = {}, values: Record<string, any> = {}) => {
    const v = {
        start: { date: '2026-12-15', time: '15:00:00' },
        duration: '45',
        status: 'Scheduled',
        contact: 'Jane Doe',
        contactId: '111',
        notes: 'Bring docs',
        ...values
    };
    return {
        id: '5001',
        name: 'Site visit',
        state: 'active',
        board: { id: BOARD },
        column_values: [
            { id: COLS.start, type: 'date', text: v.start ? `${v.start.date} ${v.start.time}` : '', value: v.start ? JSON.stringify(v.start) : null },
            { id: COLS.duration, type: 'numbers', text: v.duration, value: JSON.stringify(v.duration) },
            { id: COLS.status, type: 'text', text: v.status, value: JSON.stringify(v.status) },
            { id: COLS.contact, type: 'text', text: v.contact, value: JSON.stringify(v.contact) },
            { id: COLS.contactId, type: 'text', text: v.contactId, value: JSON.stringify(v.contactId) },
            { id: COLS.notes, type: 'long_text', text: v.notes, value: JSON.stringify({ text: v.notes }) }
        ],
        ...overrides
    };
};

// A fake Monday API. `handlers` answers each operation; every call is recorded.
function fakeMonday(handlers: Record<string, (variables: any, query: string) => any>) {
    const calls: any[] = [];
    const fn = jest.fn(async (token: string, query: string, variables: any) => {
        calls.push({ token, query, variables });
        // The longest matching key wins (next_items_page also contains "items_page").
        const key = Object.keys(handlers).filter(k => query.includes(k)).sort((a, b) => b.length - a.length)[0];
        if (!key) throw new Error(`unexpected Monday call: ${query}`);
        return handlers[key](variables, query);
    });
    return { fn, calls };
}

function makeApi(handlers: Record<string, any>, options: { licenseError?: any } = {}) {
    const monday = fakeMonday(handlers);
    const helpers = { validateLicenseOrFail: jest.fn(async () => options.licenseError ?? null), mondayRequest: monday.fn };
    return { api: createAppointmentInterfaces(helpers), calls: monday.calls, helpers };
}

const columnsHandler = () => ({ data: { boards: [{ id: BOARD, columns: BOARD_COLUMNS }] } });
const userWithBoard = () => ({ platformAdditionalInfo: { appointmentBoardId: BOARD }, userSettings: {} });
const authHeader = 'Bearer tok';

beforeEach(() => clearColumnCache());

describe('helpers', () => {
    test('maps an item', () => {
        expect(mapAppointment(item(), COLS)).toEqual({
            id: '5001',
            thirdPartyAppointmentId: '5001',
            title: 'Site visit',
            description: 'Bring docs',
            notes: 'Bring docs',
            participantName: 'Jane Doe',
            startTimeUtc: '2026-12-15T15:00:00.000Z',
            durationMinutes: 45,
            status: 'scheduled',
            contactId: '111',
            boardId: BOARD,
            attendees: [{ id: '111', name: 'Jane Doe', type: 'Contact' }]
        });
        expect(mapAppointment(item({}, { status: 'Confirmed' }), COLS).status).toBe('confirmed');
        expect(mapAppointment(item({ state: 'archived' }), COLS).status).toBe('cancelled');
        expect(mapAppointment(item({}, { start: null }), COLS).startTimeUtc).toBeNull();
    });

    test('builds column values (UTC date + time, long text, contacts)', () => {
        expect(columnValues(COLS, {
            title: 'T', start: '2026-12-15T15:00:00Z', durationMinutes: 30, status: 'confirmed',
            contacts: [{ id: '1', name: 'A' }, { id: '2', name: '' }], notes: 'n'
        })).toEqual({
            name: 'T',
            [COLS.start]: { date: '2026-12-15', time: '15:00:00' },
            [COLS.duration]: '30',
            [COLS.status]: 'Confirmed',
            [COLS.contact]: 'A',
            [COLS.contactId]: '1,2',
            [COLS.notes]: { text: 'n' }
        });
    });

    test('takes numeric item ids (with names) from the payload', () => {
        expect(contactsFrom({ contacts: [{ id: '111', name: 'Jane' }, { id: 'createNewContact' }, { id: 111 }] })).toEqual([{ id: '111', name: 'Jane' }]);
        expect(contactsFrom({ contactId: 7, contactName: 'Bo' })).toEqual([{ id: '7', name: 'Bo' }]);
        expect(contactsFrom({})).toEqual([]);
        expect(parseRange('past')).toHaveProperty('endDate');
    });
});

describe('registration', () => {
    test('withAppointments needs appointmentHelpers', () => {
        expect(() => withAppointments({})).toThrow(/appointmentHelpers/);
        expect(typeof withAppointments({ appointmentHelpers: {} }).listAppointments).toBe('function');
    });

    test('the Monday connector exports the helpers but no appointment interface', () => {
        const monday = require('../../src/connectors/monday');
        expect(typeof monday.appointmentHelpers.mondayRequest).toBe('function');
        expect(typeof monday.appointmentHelpers.validateLicenseOrFail).toBe('function');
        expect(monday.createAppointment).toBeUndefined();
    });
});

describe('board resolution', () => {
    test('the appointmentBoardId setting wins', async () => {
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            items_page: () => ({ data: { boards: [{ items_page: { cursor: null, items: [] } }] } })
        });
        await api.listAppointments({ user: { userSettings: { appointmentBoardId: { value: '777' } }, platformAdditionalInfo: { appointmentBoardId: BOARD } }, authHeader, range: 'upcoming' });
        expect(calls[0].variables.boardId).toEqual(['777']);
        expect(calls[0].token).toBe('tok');
    });

    test('finds the board by name and remembers it; list never creates it', async () => {
        const update = jest.fn(async () => {});
        const user: any = { platformAdditionalInfo: { boardId: '1' }, userSettings: {}, update };
        const { api, calls } = makeApi({
            'boards(limit': () => ({ data: { boards: [{ id: '1', name: 'Contacts' }, { id: BOARD, name: BOARD_NAME.toUpperCase() }] } }),
            'columns {': columnsHandler,
            items_page: () => ({ data: { boards: [{ items_page: { cursor: null, items: [] } }] } })
        });
        await api.listAppointments({ user, authHeader, range: 'upcoming' });
        expect(update).toHaveBeenCalledWith({ platformAdditionalInfo: { boardId: '1', appointmentBoardId: BOARD } });
        expect(calls.some(c => c.query.includes('create_board'))).toBe(false);
    });

    test('no board yet: list is empty and nothing is created', async () => {
        const { api, calls } = makeApi({ 'boards(limit': () => ({ data: { boards: [] } }) });
        expect(await api.listAppointments({ user: { userSettings: {} }, authHeader, range: 'upcoming' })).toEqual({ appointments: [] });
        expect(calls).toHaveLength(1);
    });

    test('the first create makes the board and its missing columns', async () => {
        const created: any[] = [];
        const { api, calls } = makeApi({
            'boards(limit': () => ({ data: { boards: [{ id: '1', name: 'Contacts' }] } }),
            create_board: () => ({ data: { create_board: { id: BOARD } } }),
            'columns {': () => ({ data: { boards: [{ id: BOARD, columns: [{ id: 'name', title: 'Name', type: 'name' }] }] } }),
            create_column: (v: any, q: string) => { created.push([v.title, q.match(/column_type: (\w+)/)[1]]); return { data: { create_column: { id: `c${created.length}` } } }; },
            create_item: (v: any) => ({ data: { create_item: { id: '5001', name: v.name, state: 'active', board: { id: BOARD }, column_values: [] } } })
        });
        const result = await api.createAppointment({ user: { userSettings: {} }, authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111', name: 'Jane' }] } });
        expect(calls.find(c => c.query.includes('create_board')).variables).toEqual({ name: BOARD_NAME });
        expect(created).toEqual([
            ['Start', 'date'], ['Duration (min)', 'numbers'], ['Appointment Status', 'text'],
            ['Contact', 'text'], ['Contact ID', 'text'], ['Notes', 'long_text']
        ]);
        expect(result.appointmentId).toBe('5001');
    });
});

describe('listAppointments', () => {
    test('lists active items in the window, sorted, following the cursor', async () => {
        const { api } = makeApi({
            'columns {': columnsHandler,
            items_page: () => ({ data: { boards: [{ items_page: { cursor: 'c1', items: [item({ id: '2' }, { start: { date: '2026-12-16', time: '09:00:00' } }), item({ id: 'x' }, { start: null })] } }] } }),
            next_items_page: (v: any) => {
                expect(v.cursor).toBe('c1');
                return { data: { next_items_page: { cursor: null, items: [item({ id: '1' }), item({ id: '3' }, { start: { date: '2027-03-01', time: '09:00:00' } })] } } };
            }
        });
        const result = await api.listAppointments({ user: userWithBoard(), authHeader, range: { startDate: '2026-12-15', endDate: '2026-12-20' } });
        expect(result.appointments.map((a: any) => a.id)).toEqual(['1', '2']);
    });

    test('a GraphQL error is shown, not thrown', async () => {
        const { api } = makeApi({ 'columns {': () => ({ errors: [{ message: 'Board not found' }] }) });
        const result = await api.listAppointments({ user: userWithBoard(), authHeader, range: 'upcoming' });
        expect(result.successful).toBe(false);
        expect(result.returnMessage.message).toBe('Monday did not list appointments: Board not found.');
    });

    test('an HTTP 401 goes to core', async () => {
        const error: any = new Error('unauthorized');
        error.response = { status: 401 };
        const { api } = makeApi({ 'columns {': () => { throw error; } });
        await expect(api.listAppointments({ user: userWithBoard(), authHeader, range: 'upcoming' })).rejects.toBe(error);
    });

    test('returns the license error without calling Monday', async () => {
        const licenseError = { successful: false };
        const { api, calls } = makeApi({}, { licenseError });
        expect(await api.listAppointments({ user: userWithBoard(), authHeader })).toBe(licenseError);
        expect(calls).toHaveLength(0);
    });
});

describe('createAppointment', () => {
    test('creates the item with UTC start, duration, status, contact and notes', async () => {
        let vars: any;
        const { api } = makeApi({
            'columns {': columnsHandler,
            create_item: (v: any) => { vars = v; return { data: { create_item: item({ name: v.name }) } }; }
        });
        const result = await api.createAppointment({
            user: userWithBoard(), authHeader,
            payload: { title: ' Site visit ', startTimeUtc: '2026-12-15T15:00:00Z', durationMinutes: 45, summary: 'Bring docs', contacts: [{ id: '111', name: 'Jane Doe' }] }
        });
        expect(vars.boardId).toBe(BOARD);
        expect(vars.name).toBe('Site visit');
        expect(JSON.parse(vars.values)).toEqual({
            [COLS.start]: { date: '2026-12-15', time: '15:00:00' },
            [COLS.duration]: '45',
            [COLS.status]: 'Scheduled',
            [COLS.contact]: 'Jane Doe',
            [COLS.contactId]: '111',
            [COLS.notes]: { text: 'Bring docs' }
        });
        expect(result.appointment.startTimeUtc).toBe('2026-12-15T15:00:00.000Z');
        expect(result.returnMessage.message).toBe(`Appointment added to the "${BOARD_NAME}" board.`);
    });

    test('needs a contact and a start time', async () => {
        const { api } = makeApi({});
        expect((await api.createAppointment({ user: userWithBoard(), authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z' } })).returnMessage.message)
            .toBe('Please add the Monday contact this appointment is for.');
        expect((await api.createAppointment({ user: userWithBoard(), authHeader, payload: { contacts: [{ id: '111' }] } })).returnMessage.message)
            .toBe('Please choose a start time for the appointment.');
    });

    test('defaults the title from the contact', async () => {
        let vars: any;
        const { api } = makeApi({ 'columns {': columnsHandler, create_item: (v: any) => { vars = v; return { data: { create_item: item() } }; } });
        await api.createAppointment({ user: userWithBoard(), authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111', name: 'Jane' }] } });
        expect(vars.name).toBe('Jane – Appointment');
        expect(JSON.parse(vars.values)[COLS.duration]).toBe('60');
    });

    test('looks up missing contact names from Monday, keeping the id order', async () => {
        let vars: any;
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            '{ id name }': (v: any) => ({ data: { items: [{ id: '333', name: 'Cara' }, { id: '111', name: 'Jane Doe' }] } }),
            create_item: (v: any) => { vars = v; return { data: { create_item: item() } }; }
        });
        await api.createAppointment({
            user: userWithBoard(), authHeader,
            payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111' }, { id: '222', name: 'Bo' }, { id: '333' }] }
        });
        expect(calls.find(c => c.query.includes('{ id name }')).variables).toEqual({ ids: ['111', '333'] });
        const values = JSON.parse(vars.values);
        expect(values[COLS.contact]).toBe('Jane Doe, Bo, Cara');
        expect(values[COLS.contactId]).toBe('111,222,333');
        expect(vars.name).toBe('Jane Doe – Appointment');
    });

    test('uses the payload name without a lookup', async () => {
        const { api, calls } = makeApi({ 'columns {': columnsHandler, create_item: () => ({ data: { create_item: item() } }) });
        await api.createAppointment({ user: userWithBoard(), authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111', name: 'Jane' }] } });
        expect(calls.some(c => c.query.includes('{ id name }'))).toBe(false);
    });

    test('a failed name lookup does not block the create', async () => {
        let vars: any;
        const { api } = makeApi({
            'columns {': columnsHandler,
            '{ id name }': () => ({ errors: [{ message: 'Permission denied' }] }),
            create_item: (v: any) => { vars = v; return { data: { create_item: item() } }; }
        });
        const result = await api.createAppointment({ user: userWithBoard(), authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111' }] } });
        expect(result.appointmentId).toBe('5001');
        const values = JSON.parse(vars.values);
        expect(values[COLS.contact]).toBe('');
        expect(values[COLS.contactId]).toBe('111');
        expect(vars.name).toBe('Appointment');
    });
});

describe('existing appointments', () => {
    test('an item on another board is never touched', async () => {
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [item({ board: { id: '1' } })] } })
        });
        expect((await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { title: 'x' } })).returnMessage.message).toBe('This appointment no longer exists in Monday.');
        expect((await api.cancelAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001' })).returnMessage.message).toBe('Appointment was already removed from Monday.');
        expect(calls.some(c => /archive_item|change_multiple/.test(c.query))).toBe(false);
    });

    test('refresh returns the item', async () => {
        const { api } = makeApi({ 'columns {': columnsHandler, 'items(ids': () => ({ data: { items: [item()] } }) });
        expect((await api.refreshAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001' })).appointment.title).toBe('Site visit');
    });

    test('update writes only what changed', async () => {
        let vars: any;
        const { api } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [item()] } }),
            change_multiple_column_values: (v: any) => { vars = v; return { data: { change_multiple_column_values: item({ name: 'Renewal' }, { start: { date: '2026-12-16', time: '16:30:00' } }) } }; }
        });
        const result = await api.updateAppointment({
            user: userWithBoard(), authHeader, appointmentId: '5001',
            patchBody: { startTimeUtc: '2026-12-16T16:30:00Z', durationMinutes: 45, title: 'Renewal', summary: 'Bring docs' }
        });
        expect(vars.itemId).toBe('5001');
        expect(JSON.parse(vars.values)).toEqual({ name: 'Renewal', [COLS.start]: { date: '2026-12-16', time: '16:30:00' } });
        expect(result.appointment.startTimeUtc).toBe('2026-12-16T16:30:00.000Z');
    });

    test('update with new contacts looks up their names; same contacts are not rewritten', async () => {
        let vars: any;
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [item()] } }),
            '{ id name }': () => ({ data: { items: [{ id: '222', name: 'Bo Lee' }] } }),
            change_multiple_column_values: (v: any) => { vars = v; return { data: { change_multiple_column_values: item({}, { contact: 'Bo Lee', contactId: '222' }) } }; }
        });
        const result = await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { contacts: [{ id: '222' }] } });
        expect(JSON.parse(vars.values)).toEqual({ [COLS.contact]: 'Bo Lee', [COLS.contactId]: '222' });
        expect(result.appointment.participantName).toBe('Bo Lee');
        vars = null;
        const before = calls.length;
        await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { contacts: [{ id: '111' }] } });
        expect(vars).toBeNull();
        expect(calls.slice(before).some(c => c.query.includes('{ id name }'))).toBe(false);
    });

    test('update with no change makes no write', async () => {
        const { api, calls } = makeApi({ 'columns {': columnsHandler, 'items(ids': () => ({ data: { items: [item()] } }) });
        await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { title: 'Site visit', startTimeUtc: '2026-12-15T15:00:00Z' } });
        expect(calls.some(c => c.query.includes('change_multiple'))).toBe(false);
    });

    test('confirm sets the status text once; status routes work', async () => {
        const writes: any[] = [];
        let current = item();
        const { api } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [current] } }),
            change_multiple_column_values: (v: any) => { writes.push(JSON.parse(v.values)); current = item({}, { status: 'Confirmed' }); return { data: { change_multiple_column_values: current } }; }
        });
        const result = await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { status: 'confirmed' } });
        expect(result.appointment.status).toBe('confirmed');
        expect(writes).toEqual([{ [COLS.status]: 'Confirmed' }]);
        await api.confirmAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001' });
        expect(writes).toHaveLength(1);
        await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { status: 'scheduled' } });
        expect(writes[1]).toEqual({ [COLS.status]: 'Scheduled' });
    });

    test('cancel archives the item; an archived one is already cancelled', async () => {
        let archived: any = null;
        let current = item();
        const { api } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [current] } }),
            archive_item: (v: any) => { archived = v.itemId; return { data: { archive_item: { id: v.itemId } } }; }
        });
        const result = await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { status: 'cancelled' } });
        expect(archived).toBe('5001');
        expect(result.appointment.status).toBe('cancelled');
        current = item({ state: 'archived' });
        expect((await api.cancelAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001' })).returnMessage.message).toBe('Appointment was already cancelled.');
        expect((await api.confirmAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001' })).successful).toBe(false);
        expect((await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { title: 'x' } })).successful).toBe(false);
    });

    test('a non-numeric id is gone without a call for it', async () => {
        const { api, calls } = makeApi({ 'columns {': columnsHandler });
        expect((await api.refreshAppointment({ user: userWithBoard(), authHeader, appointmentId: 'abc' })).returnMessage.message).toBe('This appointment no longer exists in Monday.');
        expect(calls.some(c => c.query.includes('items(ids'))).toBe(false);
    });
});

export {};