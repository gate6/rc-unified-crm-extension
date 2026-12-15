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
const { createAppointmentInterfaces, withAppointments, mapAppointment, contactsFrom, columnValues, parseRange, clearColumnCache, timelineIdsOf, timelineEntry, BOARD_NAME, ACTIVITY_NAME } = require('../../src/connectors/monday/appointments');

const BOARD = '900';
const COLS = { start: 'date_1', duration: 'numbers_1', status: 'text_1', contact: 'text_2', contactId: 'text_3', notes: 'long_text_1', timeline: 'text_4' };
const BOARD_COLUMNS = [
    { id: 'name', title: 'Name', type: 'name' },
    { id: COLS.start, title: 'Start', type: 'date' },
    { id: COLS.duration, title: 'Duration (min)', type: 'numbers' },
    { id: COLS.status, title: 'Appointment Status', type: 'text' },
    { id: COLS.contact, title: 'Contact', type: 'text' },
    { id: COLS.contactId, title: 'Contact ID', type: 'text' },
    { id: COLS.notes, title: 'Notes', type: 'long_text' },
    { id: COLS.timeline, title: 'Timeline Item ID', type: 'text' }
];

const item = (overrides: Record<string, any> = {}, values: Record<string, any> = {}) => {
    const v = {
        start: { date: '2026-12-15', time: '15:00:00' },
        duration: '45',
        status: 'Scheduled',
        contact: 'Jane Doe',
        contactId: '111',
        notes: 'Bring docs',
        timeline: '',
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
            { id: COLS.notes, type: 'long_text', text: v.notes, value: JSON.stringify({ text: v.notes }) },
            { id: COLS.timeline, type: 'text', text: v.timeline, value: JSON.stringify(v.timeline) }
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
const userWithBoard = () => ({ hostname: 'acme.monday.com', platformAdditionalInfo: { appointmentBoardId: BOARD }, userSettings: {} });

// Fake custom-activity and timeline calls; `log` records what was created and deleted.
function timelineFake(opts: { activities?: any[]; failCreate?: boolean; failDelete?: boolean } = {}) {
    const log: { created: any[]; deleted: string[]; activityCreated: any[] } = { created: [], deleted: [], activityCreated: [] };
    let n = 0;
    const handlers = {
        custom_activity: () => ({ data: { custom_activity: opts.activities ?? [{ id: 'act-1', name: ACTIVITY_NAME }] } }),
        create_custom_activity: (v: any) => { log.activityCreated.push(v); return { data: { create_custom_activity: { id: 'act-new' } } }; },
        create_timeline_item: (v: any) => {
            if (opts.failCreate) return { errors: [{ message: 'Timeline unavailable' }] };
            log.created.push(v);
            return { data: { create_timeline_item: { id: `tl-${++n}` } } };
        },
        delete_timeline_item: (v: any) => {
            log.deleted.push(v.id);
            return opts.failDelete ? { errors: [{ message: 'Timeline item not found' }] } : { data: { delete_timeline_item: { id: v.id } } };
        }
    };
    return { handlers, log };
}
// Only the writes that change appointment fields (not the timeline-id write).
const fieldWrites = (calls: any[]) => calls.filter(c => c.query.includes('change_multiple')).map(c => JSON.parse(c.variables.values)).filter(v => !(COLS.timeline in v));
const timelineWrites = (calls: any[]) => calls.filter(c => c.query.includes('change_multiple')).map(c => JSON.parse(c.variables.values)).filter(v => COLS.timeline in v);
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
            ['Contact', 'text'], ['Contact ID', 'text'], ['Notes', 'long_text'], ['Timeline Item ID', 'text']
        ]);
        expect(result.appointmentId).toBe('5001');
    });

    // A brand-new board as Monday creates it: no matching board yet, placeholder items on it.
    const newBoardApi = (extra: Record<string, any> = {}) => makeApi({
        'boards(limit': () => ({ data: { boards: [{ id: '1', name: 'Contacts' }] } }),
        create_board: () => ({ data: { create_board: { id: BOARD } } }),
        'items_page(limit: 50)': () => ({ data: { boards: [{ items_page: { items: [{ id: '70', name: 'Task 1' }, { id: '71', name: 'Task 2' }] } }] } }),
        delete_item: (v: any) => ({ data: { delete_item: { id: v.itemId } } }),
        'columns {': columnsHandler,
        ...timelineFake().handlers,
        change_multiple_column_values: () => ({ data: { change_multiple_column_values: item() } }),
        create_item: () => ({ data: { create_item: item() } }),
        ...extra
    });

    test('a new board: its placeholder items are deleted before the appointment is added', async () => {
        const { api, calls } = newBoardApi();
        const result = await api.createAppointment({ user: { hostname: 'acme.monday.com', userSettings: {} }, authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111', name: 'Jane' }] } });
        expect(calls.find(c => c.query.includes('items_page(limit: 50)')).variables).toEqual({ boardId: [BOARD] });
        expect(calls.filter(c => c.query.includes('delete_item')).map(c => c.variables.itemId)).toEqual(['70', '71']);
        const order = calls.map(c => c.query).filter(q => /create_board|delete_item|create_item/.test(q)).map(q => q.match(/create_board|delete_item|create_item/)[0]);
        expect(order).toEqual(['create_board', 'delete_item', 'delete_item', 'create_item']);
        expect(result.appointmentId).toBe('5001');
    });

    test('a failed placeholder clean-up does not block the appointment', async () => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        const { api } = newBoardApi({ delete_item: (v: any) => (v.itemId === '70' ? { errors: [{ message: 'Permission denied' }] } : { data: { delete_item: { id: v.itemId } } }) });
        const result = await api.createAppointment({ user: { userSettings: {} }, authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111', name: 'Jane' }] } });
        expect(result.appointmentId).toBe('5001');
        // The log counts only the items really deleted.
        const removedLog = log.mock.calls.find(c => String(c[0]).includes('removed placeholder items'));
        expect(removedLog?.[1]).toEqual({ boardId: BOARD, count: 1 });
        log.mockClear();
        clearColumnCache();
        const { api: none } = newBoardApi({ delete_item: () => ({ errors: [{ message: 'Permission denied' }] }) });
        await none.createAppointment({ user: { userSettings: {} }, authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111', name: 'Jane' }] } });
        expect(log.mock.calls.some(c => String(c[0]).includes('removed placeholder items'))).toBe(false);
        log.mockRestore();
        const { api: api2 } = newBoardApi({ 'items_page(limit: 50)': () => ({ errors: [{ message: 'Rate limited' }] }) });
        clearColumnCache();
        expect((await api2.createAppointment({ user: { userSettings: {} }, authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111', name: 'Jane' }] } })).appointmentId).toBe('5001');
    });

    test('an existing board is never cleaned up', async () => {
        const { api, calls } = makeApi({
            'boards(limit': () => ({ data: { boards: [{ id: BOARD, name: BOARD_NAME }] } }),
            'columns {': columnsHandler,
            ...timelineFake().handlers,
            change_multiple_column_values: () => ({ data: { change_multiple_column_values: item() } }),
            create_item: () => ({ data: { create_item: item() } })
        });
        await api.createAppointment({ user: { userSettings: {} }, authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111', name: 'Jane' }] } });
        await api.createAppointment({ user: userWithBoard(), authHeader, payload: { startTimeUtc: '2026-12-15T15:00:00Z', contacts: [{ id: '111', name: 'Jane' }] } });
        expect(calls.some(c => /delete_item|items_page\(limit: 50\)|create_board/.test(c.query))).toBe(false);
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
            ...timelineFake().handlers,
            change_multiple_column_values: () => ({ data: { change_multiple_column_values: item() } }),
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
        expect(calls.some(c => c.query.includes('items(ids: $ids) { id name }'))).toBe(false);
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
        const tl = timelineFake();
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [item()] } }),
            ...tl.handlers,
            change_multiple_column_values: () => ({ data: { change_multiple_column_values: item({ name: 'Renewal' }, { start: { date: '2026-12-16', time: '16:30:00' } }) } })
        });
        const result = await api.updateAppointment({
            user: userWithBoard(), authHeader, appointmentId: '5001',
            patchBody: { startTimeUtc: '2026-12-16T16:30:00Z', durationMinutes: 45, title: 'Renewal', summary: 'Bring docs' }
        });
        expect(calls.find(c => c.query.includes('change_multiple')).variables.itemId).toBe('5001');
        expect(fieldWrites(calls)).toEqual([{ name: 'Renewal', [COLS.start]: { date: '2026-12-16', time: '16:30:00' } }]);
        expect(result.appointment.startTimeUtc).toBe('2026-12-16T16:30:00.000Z');
        expect(result.returnMessage).toBeUndefined();
    });

    test('update with new contacts looks up their names; same contacts are not rewritten', async () => {
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [item()] } }),
            '{ id name }': () => ({ data: { items: [{ id: '222', name: 'Bo Lee' }] } }),
            ...timelineFake().handlers,
            change_multiple_column_values: () => ({ data: { change_multiple_column_values: item({}, { contact: 'Bo Lee', contactId: '222' }) } })
        });
        const result = await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { contacts: [{ id: '222' }] } });
        expect(fieldWrites(calls)).toEqual([{ [COLS.contact]: 'Bo Lee', [COLS.contactId]: '222' }]);
        expect(result.appointment.participantName).toBe('Bo Lee');
        const before = calls.length;
        await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { contacts: [{ id: '111' }] } });
        expect(calls.slice(before).some(c => /\{ id name \}|change_multiple|timeline_item/.test(c.query))).toBe(false);
    });

    test('update with no change makes no write', async () => {
        const { api, calls } = makeApi({ 'columns {': columnsHandler, 'items(ids': () => ({ data: { items: [item()] } }) });
        await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { title: 'Site visit', startTimeUtc: '2026-12-15T15:00:00Z' } });
        expect(calls.some(c => c.query.includes('change_multiple'))).toBe(false);
    });

    test('confirm sets the status text once; status routes work', async () => {
        let current = item();
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [current] } }),
            ...timelineFake().handlers,
            change_multiple_column_values: (v: any) => {
                const values = JSON.parse(v.values);
                if (values[COLS.status]) current = item({}, { status: values[COLS.status] });
                return { data: { change_multiple_column_values: current } };
            }
        });
        const result = await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { status: 'confirmed' } });
        expect(result.appointment.status).toBe('confirmed');
        expect(result.returnMessage.message).toBe('Appointment confirmed.');
        expect(fieldWrites(calls)).toEqual([{ [COLS.status]: 'Confirmed' }]);
        await api.confirmAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001' });
        expect(fieldWrites(calls)).toHaveLength(1);
        await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { status: 'scheduled' } });
        expect(fieldWrites(calls)[1]).toEqual({ [COLS.status]: 'Scheduled' });
    });

    test('cancel archives the item; an archived one is already cancelled', async () => {
        let archived: any = null;
        let current = item();
        const { api } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [current] } }),
            ...timelineFake().handlers,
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

describe('contact timeline', () => {
    const createPayload = { title: 'Site visit', startTimeUtc: '2026-12-15T15:00:00Z', durationMinutes: 45, summary: 'Bring docs', contacts: [{ id: '111', name: 'Jane Doe' }, { id: '222', name: 'Bo' }] };
    const createApi = (tl: any, extra: Record<string, any> = {}) => makeApi({
        'columns {': columnsHandler,
        ...tl.handlers,
        create_item: () => ({ data: { create_item: item({}, { contact: 'Jane Doe, Bo', contactId: '111,222' }) } }),
        change_multiple_column_values: () => ({ data: { change_multiple_column_values: item() } }),
        ...extra
    });

    test('helpers: stored ids and the entry text', () => {
        expect(timelineIdsOf(item({}, { timeline: 'a, b' }), COLS)).toEqual(['a', 'b']);
        expect(timelineIdsOf(item(), { ...COLS, timeline: undefined })).toEqual([]);
        const entry = timelineEntry({ ...mapAppointment(item({}, { status: 'Confirmed' }), COLS) }, 'https://x/boards/1/pulses/2');
        expect(entry.title).toBe('[Confirmed] Site visit');
        expect(entry.summary).toBe('Confirmed · 45 min');
        expect(entry.content).toBe('Status: Confirmed\nStart (UTC): 2026-12-15T15:00:00Z\nDuration: 45 min\nNotes: Bring docs\nAppointment: https://x/boards/1/pulses/2');
    });

    test('create adds a timeline item on each contact and stores the ids', async () => {
        const tl = timelineFake();
        const { api, calls } = createApi(tl);
        const result = await api.createAppointment({ user: userWithBoard(), authHeader, payload: createPayload });
        expect(tl.log.created.map(v => v.itemId)).toEqual(['111', '222']);
        expect(tl.log.created[0]).toEqual({
            itemId: '111',
            activityId: 'act-1',
            title: 'Site visit',
            timestamp: '2026-12-15T15:00:00Z',
            summary: 'Scheduled · 45 min',
            content: 'Status: Scheduled\nStart (UTC): 2026-12-15T15:00:00Z\nDuration: 45 min\nNotes: Bring docs\nAppointment: https://acme.monday.com/boards/900/pulses/5001',
            range: { start_timestamp: '2026-12-15T15:00:00Z', end_timestamp: '2026-12-15T15:45:00Z' }
        });
        expect(timelineWrites(calls)).toEqual([{ [COLS.timeline]: 'tl-1,tl-2' }]);
        expect(tl.log.deleted).toEqual([]);
        expect(result.returnMessage).toEqual({ message: `Appointment added to the "${BOARD_NAME}" board.`, messageType: 'success', ttl: 3000 });
    });

    test('the custom activity is found by name, remembered, and not looked up again', async () => {
        const tl = timelineFake({ activities: [{ id: 'other', name: 'Call' }, { id: 'act-9', name: ACTIVITY_NAME.toLowerCase() }] });
        const { api, calls } = createApi(tl);
        const update = jest.fn(async () => {});
        await api.createAppointment({ user: { ...userWithBoard(), update }, authHeader, payload: createPayload });
        expect(tl.log.activityCreated).toEqual([]);
        expect(tl.log.created[0].activityId).toBe('act-9');
        expect(update).toHaveBeenCalledWith({ platformAdditionalInfo: { appointmentBoardId: BOARD, appointmentActivityId: 'act-9' } });
        await api.createAppointment({ user: userWithBoard(), authHeader, payload: createPayload });
        expect(calls.filter(c => c.query.includes('query { custom_activity'))).toHaveLength(1);
    });

    test('a missing custom activity is created with valid enum values', async () => {
        const tl = timelineFake({ activities: [] });
        const { api, calls } = createApi(tl);
        await api.createAppointment({ user: userWithBoard(), authHeader, payload: createPayload });
        expect(tl.log.activityCreated).toEqual([{ name: ACTIVITY_NAME, color: 'CELTIC_BLUE', icon: 'CONFERENCE' }]);
        expect(calls.find(c => c.query.includes('create_custom_activity')).query).toContain('$color: CustomActivityColor!, $icon: CustomActivityIcon!');
        expect(tl.log.created[0].activityId).toBe('act-new');
    });

    test('a stored activity id is used without asking Monday', async () => {
        const tl = timelineFake();
        const { api, calls } = createApi(tl);
        const user = { ...userWithBoard(), platformAdditionalInfo: { appointmentBoardId: BOARD, appointmentActivityId: 'act-stored' } };
        await api.createAppointment({ user, authHeader, payload: createPayload });
        expect(calls.some(c => c.query.includes('custom_activity {'))).toBe(false);
        expect(tl.log.created[0].activityId).toBe('act-stored');
    });

    test('a timeline failure does not block the create', async () => {
        const tl = timelineFake({ failCreate: true });
        const { api, calls } = createApi(tl);
        const result = await api.createAppointment({ user: userWithBoard(), authHeader, payload: createPayload });
        expect(result.appointmentId).toBe('5001');
        expect(result.returnMessage).toEqual({
            message: `Appointment added to the "${BOARD_NAME}" board. It could not be added to the contact timeline in Monday.`,
            messageType: 'warning',
            ttl: 5000
        });
        expect(timelineWrites(calls)).toEqual([{ [COLS.timeline]: '' }]);
    });

    test('a custom-activity failure does not block the create either', async () => {
        const tl = timelineFake();
        const { api } = createApi(tl, { custom_activity: () => ({ errors: [{ message: 'Not authorized' }] }) });
        const result = await api.createAppointment({ user: userWithBoard(), authHeader, payload: createPayload });
        expect(result.appointmentId).toBe('5001');
        expect(result.returnMessage.messageType).toBe('warning');
        expect(tl.log.created).toEqual([]);
    });

    test('update deletes the old timeline items, creates new ones and stores their ids', async () => {
        const tl = timelineFake();
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [item({}, { timeline: 'old-1,old-2' })] } }),
            ...tl.handlers,
            change_multiple_column_values: (v: any) => {
                const values = JSON.parse(v.values);
                return { data: { change_multiple_column_values: COLS.timeline in values ? item() : item({ name: 'Renewal' }, { timeline: 'old-1,old-2' }) } };
            }
        });
        await api.updateAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001', patchBody: { title: 'Renewal' } });
        expect(tl.log.deleted).toEqual(['old-1', 'old-2']);
        expect(tl.log.created.map(v => [v.itemId, v.title])).toEqual([['111', 'Renewal']]);
        expect(timelineWrites(calls)).toEqual([{ [COLS.timeline]: 'tl-1' }]);
    });

    test('confirm recreates the timeline item marked Confirmed', async () => {
        const tl = timelineFake();
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [item({}, { timeline: 'old-1' })] } }),
            ...tl.handlers,
            change_multiple_column_values: () => ({ data: { change_multiple_column_values: item({}, { status: 'Confirmed', timeline: 'old-1' }) } })
        });
        const result = await api.confirmAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001' });
        expect(tl.log.deleted).toEqual(['old-1']);
        expect(tl.log.created[0].title).toBe('[Confirmed] Site visit');
        expect(tl.log.created[0].summary).toBe('Confirmed · 45 min');
        expect(timelineWrites(calls)).toEqual([{ [COLS.timeline]: 'tl-1' }]);
        expect(result.returnMessage.message).toBe('Appointment confirmed.');
    });

    test('cancel deletes the timeline items before archiving', async () => {
        const tl = timelineFake();
        const { api, calls } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [item({}, { timeline: 'old-1,old-2' })] } }),
            ...tl.handlers,
            archive_item: (v: any) => ({ data: { archive_item: { id: v.itemId } } })
        });
        const result = await api.cancelAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001' });
        expect(tl.log.deleted).toEqual(['old-1', 'old-2']);
        const order = calls.map(c => c.query).filter(q => /delete_timeline_item|archive_item/.test(q)).map(q => (q.includes('archive_item') ? 'archive' : 'delete'));
        expect(order).toEqual(['delete', 'delete', 'archive']);
        expect(result.appointment.status).toBe('cancelled');
    });

    test('an already-deleted timeline item is not an error', async () => {
        const tl = timelineFake({ failDelete: true });
        let archived = false;
        const { api } = makeApi({
            'columns {': columnsHandler,
            'items(ids': () => ({ data: { items: [item({}, { timeline: 'gone-1' })] } }),
            ...tl.handlers,
            archive_item: (v: any) => { archived = true; return { data: { archive_item: { id: v.itemId } } }; }
        });
        const result = await api.cancelAppointment({ user: userWithBoard(), authHeader, appointmentId: '5001' });
        expect(tl.log.deleted).toEqual(['gone-1']);
        expect(archived).toBe(true);
        expect(result.successful).toBe(true);
        expect(result.returnMessage.message).toBe('Appointment cancelled. Monday keeps it in the board archive.');
    });
});

export {};