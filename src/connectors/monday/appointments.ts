// @ts-nocheck
// Monday.com appointments for App Connect's Appointment (Event) tab.
//
// Registered ONLY on the gate6 test connectors (see src/index.ts); the production 'monday'
// connector does not expose these interfaces, so App Connect never shows the tab for it.
//
// Monday has no appointment object, so appointments are items on their own board:
//   - Board: the `appointmentBoardId` user setting if set; otherwise the board stored on the user
//     record (platformAdditionalInfo.appointmentBoardId); otherwise an active board named
//     "RingCentral Appointments"; otherwise that board is created (public, so the team sees it),
//     and the placeholder items Monday puts on a new board ("Task 1") are deleted.
//     The contacts board is never used for appointments.
//   - Columns, found by title and created when missing:
//       Start (date, stored in UTC), Duration (min) (numbers), Appointment Status (text:
//       Scheduled | Confirmed), Contact (text, name), Contact ID (text, Monday item id of the
//       contact), Notes (long text). The item name is the title.
//   - Cancel archives the item (Monday keeps it in the board's archive for 30 days, so it can
//     be restored); archived items are not listed and refresh as cancelled.
//   - Every read checks that the item is on the appointment board, so an id from elsewhere
//     (a contact item) is never edited or archived.
//   - Contact timeline ("Emails & Activities"): each appointment also gets a timeline item on
//     every contact item, under a custom activity named "RingCentral Appointment" (found, or
//     created once, and remembered in platformAdditionalInfo.appointmentActivityId). Timeline
//     items cannot be edited, so any change (and confirm) deletes them and creates new ones;
//     cancel deletes them. Their ids are kept in the "Timeline Item ID" column. A timeline
//     failure never fails the appointment: it is logged and noted in the message.
//     The title is the appointment title only; the timeline card shows the date and time, and the
//     content keeps "Start (UTC): ...". `timestamp` is sent (the schema requires it).
const moment = require('moment');
const apiLog = require('../shared/apiLogger');

const BOARD_NAME = 'RingCentral Appointments';
const COLUMNS = {
    start: { title: 'Start', type: 'date' },
    duration: { title: 'Duration (min)', type: 'numbers' },
    status: { title: 'Appointment Status', type: 'text' },
    contact: { title: 'Contact', type: 'text' },
    contactId: { title: 'Contact ID', type: 'text' },
    notes: { title: 'Notes', type: 'long_text' },
    timeline: { title: 'Timeline Item ID', type: 'text' }
};
const ACTIVITY_NAME = 'RingCentral Appointment';
// Valid CustomActivityColor / CustomActivityIcon values in Monday's current schema.
const ACTIVITY_COLOR = 'CELTIC_BLUE';
const ACTIVITY_ICON = 'CONFERENCE';
const TIMELINE_FAILED_NOTE = 'It could not be added to the contact timeline in Monday.';
const STATUS_LABELS = { scheduled: 'Scheduled', confirmed: 'Confirmed' };
const DEFAULT_PAST_DAYS = 1;
const DEFAULT_FUTURE_DAYS = 30;
const PAGE_SIZE = 200;
const MAX_PAGES = 5;
const GONE_MESSAGE = 'This appointment no longer exists in Monday.';
const ITEM_FIELDS = 'id name state board { id } column_values { id type text value }';

// boardId -> { columns: { key: columnId }, expiry }
const columnCache = new Map();
const COLUMN_CACHE_TTL_MS = 5 * 60 * 1000;
// account hostname -> custom activity id
const activityCache = new Map();

function failure(message, messageType = 'warning') {
    return { successful: false, returnMessage: { message, messageType, ttl: 5000 } };
}

function tokenFrom(authHeader, user) {
    return String(authHeader || '').replace(/^Bearer\s+/i, '') || user?.accessToken;
}

function toUtcIso(value) {
    if (!value) return null;
    const parsed = moment.utc(value);
    return parsed.isValid() ? parsed.toISOString() : null;
}

function parseJson(text) {
    if (!text || typeof text !== 'string') return null;
    try { return JSON.parse(text); } catch (error) { return null; }
}

function parseRange(range) {
    if (range && typeof range === 'object') return range;
    if (typeof range !== 'string' || !range.trim()) return null;
    const text = range.trim();
    if (text.startsWith('{')) return parseJson(text);
    const day = (offset) => moment.utc().add(offset, 'days').format('YYYY-MM-DD');
    switch (text.toLowerCase()) {
        case 'upcoming': return { startDate: day(0), endDate: day(90) };
        case 'today': return { startDate: day(0), endDate: day(0) };
        case 'past': return { startDate: day(-90), endDate: day(-1) };
        case 'all': return { startDate: day(-90), endDate: day(90) };
        default: return null;
    }
}

function rangeWindow(rawRange) {
    const range = parseRange(rawRange);
    const rangeStart = range?.startDate ? moment.utc(range.startDate).startOf('day') : (toUtcIso(range?.startTime) ? moment.utc(range.startTime) : null);
    const rangeEnd = range?.endDate ? moment.utc(range.endDate).add(1, 'day').startOf('day') : (toUtcIso(range?.endTime) ? moment.utc(range.endTime) : null);
    return {
        from: rangeStart || moment.utc().subtract(DEFAULT_PAST_DAYS, 'days').startOf('day'),
        to: rangeEnd || moment.utc().add(DEFAULT_FUTURE_DAYS, 'days').endOf('day')
    };
}

// The contacts in the create payload ({ id, name }), Monday item ids being numeric.
function contactsFrom(payload) {
    const list = payload?.contacts ?? payload?.attendees ?? (payload?.attendee ? [payload.attendee] : []);
    const contacts = [];
    for (const entry of (Array.isArray(list) ? list : [list])) {
        const id = String((typeof entry === 'object' ? entry?.id : entry) ?? '').trim();
        if (/^\d+$/.test(id) && !contacts.some(c => c.id === id)) {
            contacts.push({ id, name: String((typeof entry === 'object' && (entry?.name || entry?.displayName)) || '').trim() });
        }
    }
    if (contacts.length === 0 && /^\d+$/.test(String(payload?.contactId ?? '').trim())) {
        contacts.push({ id: String(payload.contactId).trim(), name: String(payload?.contactName || '').trim() });
    }
    return contacts;
}

// Column values to write, keyed by column id.
function columnValues(columns, { start, durationMinutes, status, contacts, notes, title, timelineIds }: any) {
    const values = {};
    if (title !== undefined) values.name = title;
    if (start) {
        const s = moment.utc(start);
        values[columns.start] = { date: s.format('YYYY-MM-DD'), time: s.format('HH:mm:ss') };
    }
    if (durationMinutes) values[columns.duration] = String(durationMinutes);
    if (status) values[columns.status] = STATUS_LABELS[status] || STATUS_LABELS.scheduled;
    if (contacts) {
        values[columns.contact] = contacts.map(c => c.name).filter(Boolean).join(', ');
        values[columns.contactId] = contacts.map(c => c.id).join(',');
    }
    if (notes !== undefined) values[columns.notes] = { text: notes };
    if (timelineIds !== undefined && columns.timeline) values[columns.timeline] = timelineIds.join(',');
    return values;
}

// The timeline item ids stored on an appointment item.
function timelineIdsOf(item, columns) {
    if (!columns?.timeline) return [];
    const cv = (item?.column_values || []).find(c => c.id === columns.timeline);
    return String(cv?.text || '').split(',').map(s => s.trim()).filter(Boolean);
}

// The contact-timeline title, summary and content for an appointment (as mapAppointment gives it).
function timelineEntry(appointment, link) {
    const confirmed = appointment.status === 'confirmed';
    const statusLabel = confirmed ? 'Confirmed' : 'Scheduled';
    const start = appointment.startTimeUtc ? moment.utc(appointment.startTimeUtc).format('YYYY-MM-DDTHH:mm:ss[Z]') : '';
    // The timeline card shows the date and time itself, so the title is just the appointment title.
    const title = `${confirmed ? '[Confirmed] ' : ''}${appointment.title}`;
    const summary = `${statusLabel} · ${appointment.durationMinutes || 0} min`;
    const lines = [
        `Status: ${statusLabel}`,
        `Start (UTC): ${start || 'not set'}`,
        `Duration: ${appointment.durationMinutes || 0} min`,
        ...(appointment.notes ? [`Notes: ${appointment.notes}`] : []),
        ...(link ? [`Appointment: ${link}`] : [])
    ];
    return { title, summary, content: lines.join('\n') };
}

function mapAppointment(item, columns) {
    const byId = {};
    for (const cv of item?.column_values || []) byId[cv.id] = cv;
    const dateValue = parseJson(byId[columns.start]?.value);
    let start = null;
    if (dateValue?.date) {
        start = moment.utc(`${dateValue.date} ${dateValue.time || '00:00:00'}`, 'YYYY-MM-DD HH:mm:ss', true);
        if (!start.isValid()) start = null;
    }
    const contactIdsText = String(byId[columns.contactId]?.text || '').trim();
    const contactNames = String(byId[columns.contact]?.text || '').split(',').map(s => s.trim());
    const attendees = contactIdsText ? contactIdsText.split(',').map((id, i) => ({ id: id.trim(), name: contactNames[i] || '', type: 'Contact' })) : [];
    const archived = String(item?.state || '').toLowerCase() === 'archived' || String(item?.state || '').toLowerCase() === 'deleted';
    const label = String(byId[columns.status]?.text || '').trim().toLowerCase();
    const notesValue = parseJson(byId[columns.notes]?.value);
    const notes = String(notesValue?.text ?? byId[columns.notes]?.text ?? '');
    const id = String(item?.id ?? '');
    return {
        id,
        thirdPartyAppointmentId: id,
        title: item?.name || 'Appointment',
        description: notes,
        notes,
        participantName: attendees[0]?.name || '',
        startTimeUtc: start ? start.toISOString() : null,
        durationMinutes: Number(byId[columns.duration]?.text) > 0 ? Number(byId[columns.duration].text) : 0,
        status: archived ? 'cancelled' : (label === 'confirmed' ? 'confirmed' : 'scheduled'),
        contactId: attendees[0]?.id || '',
        boardId: String(item?.board?.id ?? ''),
        attendees
    };
}

// Monday's GraphQL errors as one line.
function graphqlError(res) {
    return (res?.errors || []).map(e => e?.message).filter(Boolean).join('; ');
}

// 401 goes to core (reconnect); anything that is not a 4xx too.
function shouldRethrow(error) {
    const status = error?.response?.status;
    return status === 401 || !(status >= 400 && status < 500);
}

function createAppointmentInterfaces(helpers) {
    const { mondayRequest } = helpers;

    async function request(token, query, variables, operation) {
        const res = await mondayRequest(token, query, variables, { operation });
        const message = graphqlError(res);
        if (message) {
            const error = new Error(`Monday: ${message}`);
            error.graphql = true;
            error.detail = message;
            throw error;
        }
        return res?.data;
    }

    function storedBoardId(user) {
        const setting = user?.userSettings?.appointmentBoardId?.value ?? user?.dataValues?.userSettings?.appointmentBoardId?.value;
        if (/^\d+$/.test(String(setting ?? '').trim())) return String(setting).trim();
        const pai = user?.platformAdditionalInfo || user?.dataValues?.platformAdditionalInfo || {};
        return /^\d+$/.test(String(pai.appointmentBoardId ?? '')) ? String(pai.appointmentBoardId) : null;
    }

    // Stores one value in the user's platformAdditionalInfo (best effort).
    async function rememberOnUser(user, key, value) {
        if (typeof user?.update !== 'function') return;
        const pai = user.platformAdditionalInfo || user.dataValues?.platformAdditionalInfo || {};
        if (String(pai[key] ?? '') === String(value)) return;
        try {
            await user.update({ platformAdditionalInfo: { ...pai, [key]: String(value) } });
            if (typeof user.changed === 'function') {
                user.changed('platformAdditionalInfo', true);
                if (typeof user.save === 'function') await user.save();
            }
        } catch (error) {
            console.warn(`[Monday][appointments] could not store ${key}:`, error.message);
        }
    }

    function rememberBoard(user, boardId) {
        return rememberOnUser(user, 'appointmentBoardId', boardId);
    }

    function userPai(user) {
        return user?.platformAdditionalInfo || user?.dataValues?.platformAdditionalInfo || {};
    }

    // The "RingCentral Appointment" custom activity id: memory, then the user record, then
    // Monday (found by name, or created).
    async function resolveActivity(user, token, operation) {
        const cacheKey = String(user?.hostname || user?.dataValues?.hostname || 'default');
        if (activityCache.has(cacheKey)) return activityCache.get(cacheKey);
        const stored = String(userPai(user).appointmentActivityId ?? '').trim();
        if (stored) {
            activityCache.set(cacheKey, stored);
            return stored;
        }
        const data = await request(token, 'query { custom_activity { id name } }', {}, operation);
        let id = (data?.custom_activity || []).find(a => String(a?.name || '').trim().toLowerCase() === ACTIVITY_NAME.toLowerCase())?.id;
        if (!id) {
            const created = await request(
                token,
                'mutation ($name: String!, $color: CustomActivityColor!, $icon: CustomActivityIcon!) { create_custom_activity(name: $name, color: $color, icon_id: $icon) { id } }',
                { name: ACTIVITY_NAME, color: ACTIVITY_COLOR, icon: ACTIVITY_ICON },
                operation
            );
            id = created?.create_custom_activity?.id;
            if (!id) throw new Error(`Monday did not create the "${ACTIVITY_NAME}" custom activity`);
            console.log('[Monday][appointments] created custom activity', { activityId: id });
        }
        activityCache.set(cacheKey, String(id));
        await rememberOnUser(user, 'appointmentActivityId', id);
        return String(id);
    }

    function appointmentLink(user, boardId, itemId) {
        const host = String(user?.hostname || user?.dataValues?.hostname || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
        return host ? `https://${host}/boards/${boardId}/pulses/${itemId}` : '';
    }

    // Deletes timeline items; one already gone (or any other failure) is logged, never thrown.
    async function deleteTimelineItems(token, ids, operation) {
        for (const id of ids) {
            try {
                await request(token, 'mutation ($id: String!) { delete_timeline_item(id: $id) { id } }', { id: String(id) }, operation);
            } catch (error) {
                if (!error?.graphql && error?.response?.status === 401) throw error;
                console.warn('[Monday][appointments] timeline item not deleted (may already be gone)', { timelineItemId: id, message: error?.detail || error?.message });
            }
        }
    }

    // Creates one timeline item per contact. Returns the new ids and whether any failed.
    async function createTimelineItems(user, token, boardId, appointment, operation) {
        const contactIds = (appointment.attendees || []).map(a => a.id).filter(id => /^\d+$/.test(id));
        if (contactIds.length === 0 || !appointment.startTimeUtc) return { ids: [], failed: false };
        let activityId;
        try {
            activityId = await resolveActivity(user, token, operation);
        } catch (error) {
            if (!error?.graphql && error?.response?.status === 401) throw error;
            console.warn('[Monday][appointments] custom activity unavailable; no timeline item', { message: error?.detail || error?.message });
            return { ids: [], failed: true };
        }
        const start = moment.utc(appointment.startTimeUtc);
        const end = start.clone().add(appointment.durationMinutes || 60, 'minutes');
        const entry = timelineEntry(appointment, appointmentLink(user, boardId, appointment.id));
        const ids = [];
        let failed = false;
        for (const contactId of contactIds) {
            try {
                const data = await request(
                    token,
                    'mutation ($itemId: ID!, $activityId: String!, $title: String!, $timestamp: ISO8601DateTime!, $summary: String, $content: String, $range: TimelineItemTimeRange) { create_timeline_item(item_id: $itemId, custom_activity_id: $activityId, title: $title, timestamp: $timestamp, summary: $summary, content: $content, time_range: $range) { id } }',
                    {
                        itemId: contactId,
                        activityId,
                        title: entry.title,
                        timestamp: start.format('YYYY-MM-DDTHH:mm:ss[Z]'),
                        summary: entry.summary,
                        content: entry.content,
                        range: { start_timestamp: start.format('YYYY-MM-DDTHH:mm:ss[Z]'), end_timestamp: end.format('YYYY-MM-DDTHH:mm:ss[Z]') }
                    },
                    operation
                );
                const id = data?.create_timeline_item?.id;
                if (id) ids.push(String(id));
                else failed = true;
            } catch (error) {
                if (!error?.graphql && error?.response?.status === 401) throw error;
                failed = true;
                console.warn('[Monday][appointments] timeline item not created', { contactId, appointmentId: appointment.id, message: error?.detail || error?.message });
            }
        }
        return { ids, failed };
    }

    // Replaces the appointment's timeline items (they cannot be edited) and stores the new ids.
    // Returns true when the timeline is fully up to date.
    async function syncTimeline(user, token, boardId, columns, record, operation) {
        const appointment = mapAppointment(record, columns);
        await deleteTimelineItems(token, timelineIdsOf(record, columns), operation);
        const { ids, failed } = await createTimelineItems(user, token, boardId, appointment, operation);
        if (columns.timeline) {
            try {
                await writeValues(token, boardId, appointment.id, columnValues(columns, { timelineIds: ids }), operation);
            } catch (error) {
                if (!error?.graphql && error?.response?.status === 401) throw error;
                console.warn('[Monday][appointments] timeline item ids not stored', { appointmentId: appointment.id, message: error?.detail || error?.message });
                return false;
            }
        }
        return !failed;
    }

    // The appointment board's id. With `create`, the board is created when there is none.
    async function resolveBoard(user, token, { create, operation }) {
        const stored = storedBoardId(user);
        if (stored) return stored;
        const data = await request(token, 'query { boards(limit: 500, state: active) { id name } }', {}, operation);
        const found = (data?.boards || []).find(b => String(b.name || '').trim().toLowerCase() === BOARD_NAME.toLowerCase());
        if (found) {
            await rememberBoard(user, found.id);
            return String(found.id);
        }
        if (!create) return null;
        const created = await request(
            token,
            'mutation ($name: String!) { create_board(board_name: $name, board_kind: public) { id } }',
            { name: BOARD_NAME },
            operation
        );
        const boardId = created?.create_board?.id;
        if (!boardId) throw new Error(`Monday did not create the "${BOARD_NAME}" board`);
        console.log('[Monday][appointments] created appointment board', { boardId });
        await removePlaceholderItems(token, boardId, operation);
        await rememberBoard(user, boardId);
        return String(boardId);
    }

    // Monday puts placeholder items (e.g. "Task 1") on a new board. Called only right after
    // create_board, before App Connect adds anything, so every item there is a placeholder.
    // Existing boards are never touched. Failures are logged and never block the appointment.
    async function removePlaceholderItems(token, boardId, operation) {
        let items = [];
        try {
            const data = await request(token, 'query ($boardId: [ID!]) { boards(ids: $boardId) { items_page(limit: 50) { items { id name } } } }', { boardId: [String(boardId)] }, operation);
            items = data?.boards?.[0]?.items_page?.items || [];
        } catch (error) {
            console.warn('[Monday][appointments] could not read the new board\'s placeholder items', { boardId, message: error?.detail || error?.message });
            return;
        }
        let removed = 0;
        for (const item of items) {
            try {
                await request(token, 'mutation ($itemId: ID!) { delete_item(item_id: $itemId) { id } }', { itemId: String(item.id) }, operation);
                removed++;
            } catch (error) {
                console.warn('[Monday][appointments] could not delete a placeholder item', { boardId, itemId: item.id, message: error?.detail || error?.message });
            }
        }
        if (removed) console.log('[Monday][appointments] removed placeholder items from the new board', { boardId, count: removed });
    }

    // { key: columnId } for the board, creating missing columns when `create` is set.
    async function resolveColumns(token, boardId, { create, operation }) {
        const cached = columnCache.get(boardId);
        if (cached && cached.expiry > Date.now() && (!create || Object.keys(COLUMNS).every(k => cached.columns[k]))) return cached.columns;
        const data = await request(token, 'query ($boardId: [ID!]) { boards(ids: $boardId) { id columns { id title type } } }', { boardId: [String(boardId)] }, operation);
        const board = data?.boards?.[0];
        if (!board) return null;
        const columns = {};
        for (const [key, spec] of Object.entries(COLUMNS)) {
            const match = (board.columns || []).find(c => String(c.title || '').trim().toLowerCase() === spec.title.toLowerCase());
            if (match) columns[key] = match.id;
        }
        if (create) {
            for (const [key, spec] of Object.entries(COLUMNS)) {
                if (columns[key]) continue;
                const made = await request(
                    token,
                    `mutation ($boardId: ID!, $title: String!) { create_column(board_id: $boardId, title: $title, column_type: ${spec.type}) { id } }`,
                    { boardId: String(boardId), title: spec.title },
                    operation
                );
                columns[key] = made?.create_column?.id;
            }
        }
        columnCache.set(boardId, { columns, expiry: Date.now() + COLUMN_CACHE_TTL_MS });
        return columns;
    }

    // App Connect sends contact ids without names: fill in missing names from the Monday item
    // names, keeping the order. A failed lookup leaves the names empty and never blocks the call.
    async function withContactNames(token, contacts, operation) {
        const missing = contacts.filter(c => !c.name).map(c => c.id);
        if (missing.length === 0) return contacts;
        try {
            const data = await request(token, 'query ($ids: [ID!]) { items(ids: $ids) { id name } }', { ids: missing }, operation);
            const names = new Map((data?.items || []).map(i => [String(i.id), String(i.name || '').trim()]));
            return contacts.map(c => (c.name ? c : { ...c, name: names.get(c.id) || '' }));
        } catch (error) {
            console.warn('[Monday][appointments] could not look up contact names:', error?.message);
            return contacts;
        }
    }

    // The item, only if it is on the appointment board; otherwise null.
    async function getItem(token, boardId, itemId, operation) {
        if (!/^\d+$/.test(String(itemId || ''))) return null;
        const data = await request(token, `query ($ids: [ID!]) { items(ids: $ids) { ${ITEM_FIELDS} } }`, { ids: [String(itemId)] }, operation);
        const item = data?.items?.[0];
        if (!item || String(item.board?.id ?? '') !== String(boardId)) return null;
        return item;
    }

    async function writeValues(token, boardId, itemId, values, operation) {
        const data = await request(
            token,
            `mutation ($boardId: ID!, $itemId: ID!, $values: JSON!) { change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $values) { ${ITEM_FIELDS} } }`,
            { boardId: String(boardId), itemId: String(itemId), values: JSON.stringify(values) },
            operation
        );
        return data?.change_multiple_column_values;
    }

    // The board and its columns for a call on an existing appointment, or a failure to return.
    async function context(user, authHeader, operation) {
        const token = tokenFrom(authHeader, user);
        const boardId = await resolveBoard(user, token, { create: false, operation });
        if (!boardId) return { gone: true };
        const columns = await resolveColumns(token, boardId, { create: false, operation });
        if (!columns) return { gone: true };
        return { token, boardId, columns };
    }

    function errorResult(error, verb) {
        if (!error?.graphql && shouldRethrow(error)) throw error;
        const detail = error?.detail || error?.response?.data?.error_message || error?.message || '';
        return failure(`Monday did not ${verb}${detail ? `: ${detail.replace(/^Monday:\s*/, '')}` : ''}.`, 'danger');
    }

    async function listAppointments({ user, authHeader, range: rawRange }) {
        const licenseError = await helpers.validateLicenseOrFail(user, 'listAppointments');
        if (licenseError) return licenseError;
        apiLog.logStart('Monday', 'listAppointments', { range: rawRange });
        const { from, to } = rangeWindow(rawRange);
        try {
            const ctx = await context(user, authHeader, 'listAppointments');
            if (ctx.gone) return { appointments: [] };
            const { token, boardId, columns } = ctx;
            const items = [];
            let data = await request(token, `query ($boardId: [ID!], $limit: Int!) { boards(ids: $boardId) { items_page(limit: $limit) { cursor items { ${ITEM_FIELDS} } } } }`, { boardId: [boardId], limit: PAGE_SIZE }, 'listAppointments');
            let pageData = data?.boards?.[0]?.items_page;
            for (let page = 0; pageData && page < MAX_PAGES; page++) {
                items.push(...(pageData.items || []));
                if (!pageData.cursor || page === MAX_PAGES - 1) break;
                data = await request(token, `query ($cursor: String!, $limit: Int!) { next_items_page(cursor: $cursor, limit: $limit) { cursor items { ${ITEM_FIELDS} } } }`, { cursor: pageData.cursor, limit: PAGE_SIZE }, 'listAppointments');
                pageData = data?.next_items_page;
            }
            const appointments = items
                .map(item => mapAppointment(item, columns))
                .filter(a => a.status !== 'cancelled' && a.startTimeUtc)
                .filter(a => {
                    const t = moment.utc(a.startTimeUtc).valueOf();
                    return t >= from.valueOf() && t < to.valueOf();
                })
                .sort((a, b) => moment.utc(a.startTimeUtc).valueOf() - moment.utc(b.startTimeUtc).valueOf());
            apiLog.logSuccess('Monday', 'listAppointments', { count: appointments.length, scanned: items.length, boardId });
            return { appointments };
        } catch (error) {
            apiLog.logFailure('Monday', 'listAppointments', { status: error?.response?.status ?? null, message: error?.message });
            return errorResult(error, 'list appointments');
        }
    }

    async function refreshAppointment({ user, authHeader, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user, 'refreshAppointment');
        if (licenseError) return licenseError;
        try {
            const ctx = await context(user, authHeader, 'refreshAppointment');
            if (ctx.gone) return failure(GONE_MESSAGE);
            const item = await getItem(ctx.token, ctx.boardId, appointmentId, 'refreshAppointment');
            if (!item) return failure(GONE_MESSAGE);
            return { appointment: mapAppointment(item, ctx.columns) };
        } catch (error) {
            return errorResult(error, 'read this appointment');
        }
    }

    async function createAppointment({ user, authHeader, payload }) {
        const licenseError = await helpers.validateLicenseOrFail(user, 'createAppointment');
        if (licenseError) return licenseError;
        apiLog.logStart('Monday', 'createAppointment', {});

        let contacts = contactsFrom(payload);
        if (contacts.length === 0) {
            apiLog.logFailure('Monday', 'createAppointment', { reason: 'no participant' });
            return failure('Please add the Monday contact this appointment is for.');
        }
        const startIso = toUtcIso(payload?.startTimeUtc ?? payload?.startTime);
        if (!startIso) {
            apiLog.logFailure('Monday', 'createAppointment', { reason: 'no start time' });
            return failure('Please choose a start time for the appointment.');
        }
        const durationMinutes = Number(payload?.durationMinutes) > 0 ? Math.round(Number(payload.durationMinutes)) : 60;
        const notes = payload?.summary ?? payload?.description;
        try {
            const token = tokenFrom(authHeader, user);
            contacts = await withContactNames(token, contacts, 'createAppointment');
            const title = String(payload?.title || '').trim() || (contacts[0].name ? `${contacts[0].name} – Appointment` : 'Appointment');
            const boardId = await resolveBoard(user, token, { create: true, operation: 'createAppointment' });
            const columns = await resolveColumns(token, boardId, { create: true, operation: 'createAppointment' });
            const values = columnValues(columns, {
                start: startIso,
                durationMinutes,
                status: 'scheduled',
                contacts,
                ...(typeof notes === 'string' && notes.trim() && { notes: notes.trim() })
            });
            const data = await request(
                token,
                `mutation ($boardId: ID!, $name: String!, $values: JSON!) { create_item(board_id: $boardId, item_name: $name, column_values: $values) { ${ITEM_FIELDS} } }`,
                { boardId, name: title, values: JSON.stringify(values) },
                'createAppointment'
            );
            const item = data?.create_item;
            if (!item?.id) return failure('Monday did not create the appointment.', 'danger');
            const appointment = mapAppointment(item, columns);
            const timelineOk = await syncTimeline(user, token, boardId, columns, item, 'createAppointment');
            apiLog.logSuccess('Monday', 'createAppointment', { boardId, appointmentId: item.id, contactId: contacts[0].id, start: appointment.startTimeUtc, timelineOk });
            const message = `Appointment added to the "${BOARD_NAME}" board.`;
            return {
                appointmentId: String(item.id),
                appointment,
                returnMessage: timelineOk
                    ? { message, messageType: 'success', ttl: 3000 }
                    : { message: `${message} ${TIMELINE_FAILED_NOTE}`, messageType: 'warning', ttl: 5000 }
            };
        } catch (error) {
            apiLog.logFailure('Monday', 'createAppointment', { status: error?.response?.status ?? null, message: error?.message });
            return errorResult(error, 'accept this appointment');
        }
    }

    async function confirmAppointment({ user, authHeader, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user, 'confirmAppointment');
        if (licenseError) return licenseError;
        try {
            const ctx = await context(user, authHeader, 'confirmAppointment');
            if (ctx.gone) return failure(GONE_MESSAGE);
            const item = await getItem(ctx.token, ctx.boardId, appointmentId, 'confirmAppointment');
            if (!item) return failure(GONE_MESSAGE);
            const current = mapAppointment(item, ctx.columns);
            if (current.status === 'cancelled') return failure('This appointment is cancelled in Monday, so it cannot be confirmed.');
            let record = item;
            let timelineOk = true;
            if (current.status !== 'confirmed') {
                const columns = await resolveColumns(ctx.token, ctx.boardId, { create: true, operation: 'confirmAppointment' });
                record = await writeValues(ctx.token, ctx.boardId, appointmentId, columnValues(columns, { status: 'confirmed' }), 'confirmAppointment') || item;
                // The written record has the old timeline ids and the new status.
                timelineOk = await syncTimeline(user, ctx.token, ctx.boardId, columns, record, 'confirmAppointment');
            }
            return {
                successful: true,
                appointment: mapAppointment(record, ctx.columns),
                returnMessage: timelineOk
                    ? { message: 'Appointment confirmed.', messageType: 'success', ttl: 3000 }
                    : { message: `Appointment confirmed. ${TIMELINE_FAILED_NOTE}`, messageType: 'warning', ttl: 5000 }
            };
        } catch (error) {
            return errorResult(error, 'confirm this appointment');
        }
    }

    async function cancelAppointment({ user, authHeader, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user, 'cancelAppointment');
        if (licenseError) return licenseError;
        try {
            const ctx = await context(user, authHeader, 'cancelAppointment');
            const item = ctx.gone ? null : await getItem(ctx.token, ctx.boardId, appointmentId, 'cancelAppointment');
            if (!item) {
                return { successful: true, returnMessage: { message: 'Appointment was already removed from Monday.', messageType: 'success', ttl: 3000 } };
            }
            if (mapAppointment(item, ctx.columns).status === 'cancelled') {
                return { successful: true, appointment: mapAppointment(item, ctx.columns), returnMessage: { message: 'Appointment was already cancelled.', messageType: 'success', ttl: 3000 } };
            }
            await deleteTimelineItems(ctx.token, timelineIdsOf(item, ctx.columns), 'cancelAppointment');
            await request(ctx.token, 'mutation ($itemId: ID!) { archive_item(item_id: $itemId) { id } }', { itemId: String(appointmentId) }, 'cancelAppointment');
            return {
                successful: true,
                appointment: { ...mapAppointment(item, ctx.columns), status: 'cancelled' },
                returnMessage: { message: 'Appointment cancelled. Monday keeps it in the board archive.', messageType: 'success', ttl: 3000 }
            };
        } catch (error) {
            return errorResult(error, 'cancel this appointment');
        }
    }

    async function updateAppointment({ user, authHeader, appointmentId, patchBody }) {
        const licenseError = await helpers.validateLicenseOrFail(user, 'updateAppointment');
        if (licenseError) return licenseError;

        const requestedStatus = String(patchBody?.status || '').trim().toLowerCase();
        if (requestedStatus === 'cancelled' || requestedStatus === 'canceled') return cancelAppointment({ user, authHeader, appointmentId });
        if (requestedStatus === 'confirmed') return confirmAppointment({ user, authHeader, appointmentId });

        try {
            const ctx = await context(user, authHeader, 'updateAppointment');
            if (ctx.gone) return failure(GONE_MESSAGE);
            const item = await getItem(ctx.token, ctx.boardId, appointmentId, 'updateAppointment');
            if (!item) return failure(GONE_MESSAGE);
            const current = mapAppointment(item, ctx.columns);
            if (current.status === 'cancelled') return failure('This appointment is cancelled in Monday, so it cannot be changed.');

            const change = {};
            const newStartIso = toUtcIso(patchBody?.startTimeUtc ?? patchBody?.startTime);
            if (newStartIso && newStartIso !== current.startTimeUtc) change.start = newStartIso;
            const newDuration = Number(patchBody?.durationMinutes) > 0 ? Math.round(Number(patchBody.durationMinutes)) : null;
            if (newDuration && newDuration !== current.durationMinutes) change.durationMinutes = newDuration;
            if (typeof patchBody?.title === 'string' && patchBody.title.trim() && patchBody.title.trim() !== current.title) change.title = patchBody.title.trim();
            if (requestedStatus === 'scheduled' && current.status !== 'scheduled') change.status = 'scheduled';
            const newNotes = patchBody?.summary ?? patchBody?.description;
            if (typeof newNotes === 'string' && newNotes.trim() !== current.notes.trim()) change.notes = newNotes.trim();
            const hasContacts = ['contacts', 'attendees', 'attendee', 'contactId'].some(k => patchBody?.[k] !== undefined);
            const newContacts = hasContacts ? contactsFrom(patchBody) : [];
            const currentIds = current.attendees.map(a => a.id).join(',');
            if (newContacts.length > 0 && newContacts.map(c => c.id).join(',') !== currentIds) {
                change.contacts = await withContactNames(ctx.token, newContacts, 'updateAppointment');
            }

            if (Object.keys(change).length === 0) return { appointment: current };
            const columns = await resolveColumns(ctx.token, ctx.boardId, { create: true, operation: 'updateAppointment' });
            console.log('[Monday][updateAppointment] updating', { appointmentId, fields: Object.keys(change), start: change.start });
            const record = await writeValues(ctx.token, ctx.boardId, appointmentId, columnValues(columns, change), 'updateAppointment') || item;
            const timelineOk = await syncTimeline(user, ctx.token, ctx.boardId, columns, record, 'updateAppointment');
            return {
                appointment: mapAppointment(record, columns),
                ...(!timelineOk && { returnMessage: { message: `Appointment updated. ${TIMELINE_FAILED_NOTE}`, messageType: 'warning', ttl: 5000 } })
            };
        } catch (error) {
            return errorResult(error, 'accept this change');
        }
    }

    return { listAppointments, refreshAppointment, createAppointment, updateAppointment, confirmAppointment, cancelAppointment };
}

// The Monday connector with appointments added (for the gate6 test connectors only).
function withAppointments(mondayModule) {
    const helpers = mondayModule.appointmentHelpers;
    if (!helpers) throw new Error('Monday connector does not export appointmentHelpers');
    return { ...mondayModule, ...createAppointmentInterfaces(helpers) };
}

// Clears the column and custom-activity caches.
function clearColumnCache() {
    columnCache.clear();
    activityCache.clear();
}

module.exports = {
    withAppointments,
    createAppointmentInterfaces,
    mapAppointment,
    contactsFrom,
    columnValues,
    timelineIdsOf,
    timelineEntry,
    ACTIVITY_NAME,
    parseRange,
    clearColumnCache,
    BOARD_NAME,
    COLUMNS
};

export {};
