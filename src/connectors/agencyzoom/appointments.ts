// @ts-nocheck
// AgencyZoom appointments for App Connect's Appointment (Event) tab.
//
// Registered ONLY on the gate6 test connector (see src/index.ts); the production 'agencyzoom'
// connector does not expose these interfaces, so App Connect never shows the tab for it.
//
// AgencyZoom has no calendar or appointment object in its public API, so an appointment is an
// AgencyZoom task (Task Management, per https://app.agencyzoom.com/openapi/agencyzoom.yaml):
//   - create:   POST /v1/api/tasks  { title, dueDatetime, comments, customerId, duration,
//               type: 'meeting', timeSpecific: true }  -> { id }
//   - read:     GET  /v1/api/tasks/{id}  -> Task
//   - list:     POST /v1/api/tasks/list  -> { tasks, totalCount }
//   - update:   PUT  /v1/api/tasks/{id}  (TaskCreateRequest fields + status)
//   - cancel:   DELETE /v1/api/tasks/{id}
// The search's own date filters (startDate/endDate) are on the task's CREATION date, so the list
// is filtered by the task's date/time here. Only time-specific tasks are appointments; to-dos
// without a time are left out. A Task does not return its `type`, so any time-specific task counts.
//
// Whose tasks are listed: the task list returns every task in the agency (shared by all its users)
// and a Task has no type, so the list keeps only this user's appointments:
//   - tasks App Connect created for this user (ids kept, newest first, max 500, in
//     platformAdditionalInfo.appointmentTaskIds), and
//   - when the "assigneeId" setting is set, tasks assigned to that AgencyZoom user.
// With neither, the list is empty. Reads and changes by id are not filtered.
//
// Statuses: AgencyZoom task status 0 open -> scheduled ("[Confirmed] " title prefix -> confirmed),
// 1 done -> completed, 2 cancelled -> cancelled (not listed). There is no "confirmed" state.
//
// Times: dueDatetime is "YYYY-MM-DD HH:mm:ss" with no zone. AgencyZoom reads it in the AGENCY's
// time zone, which the API does not return. The zone used for both directions, in order:
//   1. the "agencyTimezone" user setting (an IANA name such as America/New_York), when known;
//   2. the RingCentral zone name stored at login (platformAdditionalInfo.timezoneName, from the
//      manifest's rcTimezoneName) — right only when the user sits in the agency's zone;
//   3. user.timezoneOffset; 4. UTC.
// Named zones follow daylight saving.
//
// Assignee: the optional "assigneeId" user setting (an AgencyZoom user id, "177563" or "#177563")
// is sent as assigneeId on create, and on update when the task has no assignee, so the task
// shows in that user's Tasks and not only on the customer's Activities tab.
const moment = require('moment-timezone');
const axios = require('axios');
const apiLog = require('../shared/apiLogger');

const AZ_BASE_URL = 'https://api.agencyzoom.com/v1/api';
const azAppointmentClient = axios.create();
apiLog.installErrorInterceptor(azAppointmentClient, 'AgencyZoom');

const CONFIRMED_PREFIX = '[Confirmed] ';
const AZ_TIME_FORMAT = 'YYYY-MM-DD HH:mm:ss';
const READ_FORMATS = ['YYYY-MM-DD HH:mm:ss', 'YYYY-MM-DDTHH:mm:ss', 'YYYY-MM-DD HH:mm', 'YYYY-MM-DDTHH:mm', 'MM/DD/YYYY hh:mm A', 'MM/DD/YYYY HH:mm:ss', 'MM/DD/YYYY HH:mm'];
const DEFAULT_PAST_DAYS = 1;
const DEFAULT_FUTURE_DAYS = 30;
const PAGE_SIZE = 200;
const MAX_PAGES = 5;
const STATUS_OPEN = 0;
const STATUS_DONE = 1;
const STATUS_CANCELLED = 2;
const GONE_MESSAGE = 'This appointment no longer exists in AgencyZoom.';
const MAX_STORED_TASK_IDS = 500;

function failure(message, messageType = 'warning') {
    return { successful: false, returnMessage: { message, messageType, ttl: 5000 } };
}

// A user setting's value (user.userSettings[id].value), or undefined.
function settingValue(user, id) {
    const settings = user?.userSettings || user?.dataValues?.userSettings || {};
    return settings?.[id]?.value;
}

// The zone AgencyZoom times are read and written in: the agencyTimezone setting, else the stored
// RingCentral zone, when moment-timezone knows it; otherwise null (offset / UTC fallback).
function zoneName(user) {
    const setting = String(settingValue(user, 'agencyTimezone') ?? '').trim();
    if (setting && moment.tz.zone(setting)) return setting;
    const pai = user?.platformAdditionalInfo || user?.dataValues?.platformAdditionalInfo || {};
    const name = String(pai.timezoneName || '').trim();
    return name && moment.tz.zone(name) ? name : null;
}

// The assigneeId setting as a number ("177563" or "#177563"), else null.
function assigneeIdSetting(user) {
    const text = String(settingValue(user, 'assigneeId') ?? '').trim().replace(/^#/, '');
    return /^\d+$/.test(text) && Number(text) > 0 ? Number(text) : null;
}

function userPai(user) {
    return user?.platformAdditionalInfo || user?.dataValues?.platformAdditionalInfo || {};
}

// The ids of tasks App Connect created for this user, newest first.
function storedTaskIds(user) {
    const ids = userPai(user).appointmentTaskIds;
    return Array.isArray(ids) ? ids.map(id => String(id)).filter(id => /^\d+$/.test(id)) : [];
}

// Adds a created task id to the user's list (newest first, capped). A failed save is logged only.
async function rememberTaskId(user, taskId) {
    if (typeof user?.update !== 'function') return;
    const id = String(taskId);
    const pai = userPai(user);
    const appointmentTaskIds = [id, ...storedTaskIds(user).filter(existing => existing !== id)].slice(0, MAX_STORED_TASK_IDS);
    try {
        await user.update({ platformAdditionalInfo: { ...pai, appointmentTaskIds } });
        if (typeof user.changed === 'function') {
            user.changed('platformAdditionalInfo', true);
            if (typeof user.save === 'function') await user.save();
        }
    } catch (error) {
        console.warn('[AgencyZoom][appointments] could not store the appointment task id:', error?.message);
    }
}

// Whether a task is one of this user's appointments (created through App Connect, or assigned
// to the assigneeId setting).
function isMine(task, ownIds, assigneeId) {
    if (ownIds.has(String(task?.id))) return true;
    return !!assigneeId && (task?.assignees || []).some(a => Number(a?.id ?? a) === assigneeId);
}

// user.timezoneOffset as minutes east of UTC; 0 when unset. Read the way the connector's
// formatDateTime reads it ('-05:00' as a zone string, a number as moment's utcOffset does:
// -5 means hours, -300 minutes), so call notes and appointments agree.
function offsetMinutes(user) {
    const tz = user?.timezoneOffset ?? user?.dataValues?.timezoneOffset;
    if (tz === null || tz === undefined || tz === '') return 0;
    const value = (typeof tz === 'string' && tz.includes(':')) ? tz.trim() : Number(tz);
    if (typeof value === 'number' && !Number.isFinite(value)) return 0;
    return moment.utc().utcOffset(value).utcOffset();
}

function toUtcIso(value) {
    if (!value) return null;
    const parsed = moment.utc(value);
    return parsed.isValid() ? parsed.toISOString() : null;
}

// UTC instant -> AgencyZoom wall-clock date time.
function toAgencyZoomTime(value, user) {
    const zone = zoneName(user);
    if (zone) return moment.utc(value).tz(zone).format(AZ_TIME_FORMAT);
    return moment.utc(value).utcOffset(offsetMinutes(user)).format(AZ_TIME_FORMAT);
}

// AgencyZoom date time -> UTC moment, or null. A value with its own zone keeps it; a bare wall
// clock is read in the user's offset. A bare date (no time) is not an appointment time.
function fromAgencyZoomTime(value, user) {
    const text = String(value || '').trim();
    if (!text) return null;
    if (/(Z|[+-]\d{2}:?\d{2})$/.test(text) && text.includes('T')) {
        const zoned = moment.parseZone(text);
        return zoned.isValid() ? zoned.utc() : null;
    }
    const zone = zoneName(user);
    if (zone) {
        const local = moment.tz(text, READ_FORMATS, true, zone);
        return local.isValid() ? local.utc() : null;
    }
    const parsed = moment.utc(text, READ_FORMATS, true);
    if (!parsed.isValid()) return null;
    return parsed.subtract(offsetMinutes(user), 'minutes');
}

function taskTime(task, user) {
    return fromAgencyZoomTime(task?.taskDateTime, user) || fromAgencyZoomTime(task?.dueDatetime, user) || fromAgencyZoomTime(task?.dueDate, user);
}

function stripConfirmed(title) {
    let text = String(title || '');
    while (text.startsWith(CONFIRMED_PREFIX)) text = text.slice(CONFIRMED_PREFIX.length);
    return text;
}

function isConfirmedTitle(title) {
    return String(title || '').startsWith(CONFIRMED_PREFIX);
}

function mapStatus(task) {
    const status = Number(task?.status);
    if (status === STATUS_CANCELLED) return 'cancelled';
    if (status === STATUS_DONE) return 'completed';
    return isConfirmedTitle(task?.title) ? 'confirmed' : 'scheduled';
}

function mapAppointment(task, user) {
    const id = String(task?.id ?? '');
    const start = taskTime(task, user);
    const title = stripConfirmed(task?.title);
    const participantName = String(task?.customerName || '').trim();
    const contactId = task?.customerId != null ? String(task.customerId) : '';
    const notes = String(task?.comments || '');
    return {
        id,
        thirdPartyAppointmentId: id,
        title: title || (participantName ? `${participantName} – Appointment` : 'Appointment'),
        description: notes,
        notes,
        participantName,
        startTimeUtc: start ? start.toISOString() : null,
        durationMinutes: Number(task?.duration) > 0 ? Number(task.duration) : 0,
        status: mapStatus(task),
        agencyZoomStatus: task?.status ?? null,
        contactId,
        contactType: task?.customerType || 'customer',
        attendees: contactId ? [{ id: contactId, name: participantName, type: 'Contact' }] : []
    };
}

// The AgencyZoom customer ids in the create payload, in order (ids are numeric).
function contactIds(payload) {
    const list = payload?.contacts ?? payload?.attendees ?? (payload?.attendee ? [payload.attendee] : []);
    const ids = [];
    for (const entry of (Array.isArray(list) ? list : [list])) {
        const id = String((typeof entry === 'object' ? entry?.id : entry) ?? '').trim();
        if (/^\d+$/.test(id) && !ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0 && /^\d+$/.test(String(payload?.contactId ?? '').trim())) ids.push(String(payload.contactId).trim());
    return ids;
}

function parseRange(range) {
    if (range && typeof range === 'object') return range;
    if (typeof range !== 'string' || !range.trim()) return null;
    const text = range.trim();
    if (text.startsWith('{')) {
        try { return JSON.parse(text); } catch (error) { return null; }
    }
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

// AgencyZoom's error text: { error, fieldErrors: [{ field, message }] } or { message }.
function agencyZoomError(error) {
    const data = error?.response?.data;
    if (!data || typeof data !== 'object') return '';
    const fields = (data.fieldErrors || []).map(f => [f?.field, f?.message].filter(Boolean).join(': ')).filter(Boolean);
    return [data.error || data.message || '', ...fields].filter(Boolean).join('; ').trim().replace(/\.+$/, '');
}

// 401 goes to core (reconnect); anything that is not a 4xx too. Other 4xx are shown as worded.
function shouldRethrow(error) {
    const status = error?.response?.status;
    return status === 401 || !(status >= 400 && status < 500);
}

// AgencyZoom answers an unknown task id with 404, or with 400 and an error saying so.
function notFound(error) {
    const status = error?.response?.status;
    return status === 404 || (status === 400 && /not\s*found|does not exist|invalid task/i.test(agencyZoomError(error)));
}

function createAppointmentInterfaces(helpers) {
    // Every request carries the AgencyZoom JWT. If it has expired (401), log in again once with the
    // stored credentials and retry; a second 401 goes to core, which asks the user to reconnect.
    async function azRequest(user, { method, path, data, operation }) {
        const send = async (token) => azAppointmentClient.request({
            method,
            url: `${AZ_BASE_URL}${path}`,
            data,
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            _operation: operation
        });
        const token = await helpers.getRefreshedAuthToken(user);
        try {
            return (await send(token)).data;
        } catch (error) {
            if (error?.response?.status !== 401 || !user?.platformAdditionalInfo?.username) throw error;
            user.accessToken = null;
            const fresh = await helpers.getRefreshedAuthToken(user);
            return (await send(fresh)).data;
        }
    }

    async function getTask(user, appointmentId, operation) {
        if (!/^\d+$/.test(String(appointmentId || ''))) {
            const error = new Error('Invalid AgencyZoom task id');
            error.response = { status: 404 };
            throw error;
        }
        return azRequest(user, { method: 'get', path: `/tasks/${appointmentId}`, operation });
    }

    // PUT replaces the task, so every field is sent again from the current task.
    async function putTask(user, task, changes, operation) {
        const start = taskTime(task, user);
        const body = {
            title: task.title,
            comments: task.comments ?? '',
            duration: Number(task.duration) > 0 ? Number(task.duration) : 60,
            type: 'meeting',
            timeSpecific: true,
            ...(start && { dueDatetime: toAgencyZoomTime(start, user) }),
            ...(task.customerId != null && (task.customerType || 'customer') === 'customer' && { customerId: Number(task.customerId) }),
            ...(task.customerId != null && task.customerType === 'lead' && { leadId: Number(task.customerId) }),
            ...(task.assignees?.[0]?.id
                ? { assigneeId: Number(task.assignees[0].id) }
                : (assigneeIdSetting(user) && { assigneeId: assigneeIdSetting(user) })),
            status: Number(task.status) === STATUS_DONE ? STATUS_DONE : STATUS_OPEN,
            ...changes
        };
        await azRequest(user, { method: 'put', path: `/tasks/${task.id}`, data: body, operation });
        // Read back what AgencyZoom stored; fall back to the request if the read fails.
        try {
            return await getTask(user, task.id, operation);
        } catch (error) {
            return { ...task, ...body, taskDateTime: body.dueDatetime };
        }
    }

    async function listAppointments({ user, range: rawRange }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        apiLog.logStart('AgencyZoom', 'listAppointments', { range: rawRange });
        const { from, to } = rangeWindow(rawRange);
        const ownIds = new Set(storedTaskIds(user));
        const assigneeId = assigneeIdSetting(user);
        if (ownIds.size === 0 && !assigneeId) {
            // Nothing identifies this user's tasks; never show the whole agency's tasks.
            apiLog.logSuccess('AgencyZoom', 'listAppointments', { count: 0, scanned: 0, reason: 'no stored appointment ids and no assigneeId setting' });
            return { appointments: [] };
        }

        const tasks = [];
        try {
            for (let page = 0; page < MAX_PAGES; page++) {
                const data = await azRequest(user, {
                    method: 'post',
                    path: '/tasks/list',
                    data: { page, pageSize: PAGE_SIZE, status: STATUS_OPEN },
                    operation: 'listAppointments'
                });
                const rows = data?.tasks || [];
                tasks.push(...rows);
                const total = Number(data?.totalCount);
                if (rows.length < PAGE_SIZE || (Number.isFinite(total) && tasks.length >= total)) break;
            }
        } catch (error) {
            const status = error?.response?.status ?? null;
            apiLog.logFailure('AgencyZoom', 'listAppointments', { status, responseBody: apiLog.truncate(error?.response?.data), message: error?.message });
            if (shouldRethrow(error)) throw error;
            const detail = agencyZoomError(error);
            return failure(`AgencyZoom could not list appointments (HTTP ${status}${detail ? `: ${detail}` : ''}).`, 'danger');
        }

        const mine = tasks.filter(task => isMine(task, ownIds, assigneeId));
        const appointments = mine
            .filter(task => task?.timeSpecific !== false && Number(task?.status) !== STATUS_CANCELLED)
            .map(task => mapAppointment(task, user))
            .filter(a => {
                if (!a.startTimeUtc) return false;
                const t = moment.utc(a.startTimeUtc).valueOf();
                return t >= from.valueOf() && t < to.valueOf();
            })
            .sort((a, b) => moment.utc(a.startTimeUtc).valueOf() - moment.utc(b.startTimeUtc).valueOf());

        apiLog.logSuccess('AgencyZoom', 'listAppointments', { count: appointments.length, scanned: tasks.length, mine: mine.length, storedIds: ownIds.size, assigneeId });
        return { appointments };
    }

    async function refreshAppointment({ user, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        try {
            const task = await getTask(user, appointmentId, 'refreshAppointment');
            return { appointment: mapAppointment(task, user) };
        } catch (error) {
            if (notFound(error)) return failure(GONE_MESSAGE);
            throw error;
        }
    }

    async function createAppointment({ user, payload }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        apiLog.logStart('AgencyZoom', 'createAppointment', {});

        const ids = contactIds(payload);
        if (ids.length === 0) {
            apiLog.logFailure('AgencyZoom', 'createAppointment', { reason: 'no participant' });
            return failure('Please add the AgencyZoom customer this appointment is for.');
        }
        const startIso = toUtcIso(payload?.startTimeUtc ?? payload?.startTime);
        if (!startIso) {
            apiLog.logFailure('AgencyZoom', 'createAppointment', { reason: 'no start time', contactIds: ids });
            return failure('Please choose a start time for the appointment.');
        }
        const durationMinutes = Number(payload?.durationMinutes) > 0 ? Math.round(Number(payload.durationMinutes)) : 60;
        const notes = payload?.summary ?? payload?.description;
        const contactId = ids[0];
        const assigneeId = assigneeIdSetting(user);
        const body = {
            title: String(payload?.title || '').trim() || 'Appointment',
            dueDatetime: toAgencyZoomTime(startIso, user),
            duration: durationMinutes,
            type: 'meeting',
            timeSpecific: true,
            customerId: Number(contactId),
            ...(assigneeId && { assigneeId }),
            ...(typeof notes === 'string' && notes.trim() && { comments: notes.trim() })
        };
        const zone = zoneName(user) || `offset ${offsetMinutes(user)} min`;
        console.log('[AgencyZoom][createAppointment] creating task', { contactId, receivedStartTimeUtc: startIso, dueDatetime: body.dueDatetime, zone, assigneeId, durationMinutes });

        let created;
        try {
            created = await azRequest(user, { method: 'post', path: '/tasks', data: body, operation: 'createAppointment' });
        } catch (error) {
            apiLog.logFailure('AgencyZoom', 'createAppointment', { contactId, status: error?.response?.status ?? null, responseBody: apiLog.truncate(error?.response?.data) });
            if (shouldRethrow(error)) throw error;
            const detail = agencyZoomError(error);
            return failure(`AgencyZoom did not accept this appointment${detail ? `: ${detail}` : ''}.`, 'danger');
        }
        if (created?.result === false || created?.id == null) {
            apiLog.logFailure('AgencyZoom', 'createAppointment', { contactId, reason: 'no task id returned', response: apiLog.truncate(created) });
            return failure(`AgencyZoom did not create the appointment${created?.message ? `: ${created.message}` : ''}.`, 'danger');
        }

        const taskId = String(created.id);
        await rememberTaskId(user, taskId);
        let task;
        try {
            task = await getTask(user, taskId, 'createAppointment');
        } catch (error) {
            task = { id: taskId, ...body, taskDateTime: body.dueDatetime, status: STATUS_OPEN, customerType: 'customer' };
        }
        const appointment = mapAppointment(task, user);
        apiLog.logSuccess('AgencyZoom', 'createAppointment', { contactId, appointmentId: taskId, start: appointment.startTimeUtc });
        return {
            appointmentId: taskId,
            appointment,
            returnMessage: { message: 'Appointment added to AgencyZoom as a meeting task.', messageType: 'success', ttl: 3000 }
        };
    }

    async function confirmAppointment({ user, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        try {
            const task = await getTask(user, appointmentId, 'confirmAppointment');
            if (Number(task?.status) === STATUS_CANCELLED) return failure('This appointment is cancelled in AgencyZoom, so it cannot be confirmed.');
            const record = isConfirmedTitle(task.title)
                ? task
                : await putTask(user, task, { title: `${CONFIRMED_PREFIX}${stripConfirmed(task.title)}` }, 'confirmAppointment');
            return { successful: true, appointment: mapAppointment(record, user), returnMessage: { message: 'Appointment confirmed.', messageType: 'success', ttl: 3000 } };
        } catch (error) {
            if (notFound(error)) return failure(GONE_MESSAGE);
            if (shouldRethrow(error)) throw error;
            const detail = agencyZoomError(error);
            return failure(`AgencyZoom did not confirm this appointment${detail ? `: ${detail}` : ''}.`);
        }
    }

    // AgencyZoom has a Cancelled task status but the API cannot set it (update takes 0 or 1), so
    // cancel deletes the task, the same as ServiceTitan.
    async function cancelAppointment({ user, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        try {
            const task = await getTask(user, appointmentId, 'cancelAppointment');
            if (Number(task?.status) === STATUS_CANCELLED) {
                return { successful: true, appointment: mapAppointment(task, user), returnMessage: { message: 'Appointment was already cancelled.', messageType: 'success', ttl: 3000 } };
            }
        } catch (error) {
            if (notFound(error)) {
                return { successful: true, returnMessage: { message: 'Appointment was already removed from AgencyZoom.', messageType: 'success', ttl: 3000 } };
            }
            throw error;
        }
        try {
            const res = await azRequest(user, { method: 'delete', path: `/tasks/${appointmentId}`, operation: 'cancelAppointment' });
            if (res?.result === false) {
                return failure(`AgencyZoom did not cancel this appointment${res?.message ? `: ${res.message}` : ''}.`);
            }
            return { successful: true, returnMessage: { message: 'Appointment cancelled and removed from AgencyZoom.', messageType: 'success', ttl: 3000 } };
        } catch (error) {
            if (notFound(error)) {
                return { successful: true, returnMessage: { message: 'Appointment was already removed from AgencyZoom.', messageType: 'success', ttl: 3000 } };
            }
            if (shouldRethrow(error)) throw error;
            const detail = agencyZoomError(error);
            return failure(`AgencyZoom did not cancel this appointment${detail ? `: ${detail}` : ''}.`);
        }
    }

    async function updateAppointment({ user, appointmentId, patchBody }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;

        const requestedStatus = String(patchBody?.status || '').trim().toLowerCase();
        if (requestedStatus === 'cancelled' || requestedStatus === 'canceled') return cancelAppointment({ user, appointmentId });
        if (requestedStatus === 'confirmed') return confirmAppointment({ user, appointmentId });

        let task;
        try {
            task = await getTask(user, appointmentId, 'updateAppointment');
        } catch (error) {
            if (notFound(error)) return failure(GONE_MESSAGE);
            throw error;
        }

        const changes = {};
        const newStartIso = toUtcIso(patchBody?.startTimeUtc ?? patchBody?.startTime);
        if (newStartIso) {
            const oldStart = taskTime(task, user);
            if (!oldStart || oldStart.valueOf() !== moment.utc(newStartIso).valueOf()) changes.dueDatetime = toAgencyZoomTime(newStartIso, user);
        }
        const newDuration = Number(patchBody?.durationMinutes) > 0 ? Math.round(Number(patchBody.durationMinutes)) : null;
        if (newDuration && newDuration !== Number(task.duration)) changes.duration = newDuration;

        const confirmed = isConfirmedTitle(task.title);
        if (typeof patchBody?.title === 'string' && patchBody.title.trim() && patchBody.title.trim() !== stripConfirmed(task.title)) {
            changes.title = `${confirmed ? CONFIRMED_PREFIX : ''}${patchBody.title.trim()}`;
        }
        if (requestedStatus === 'scheduled' && isConfirmedTitle(changes.title ?? task.title)) {
            changes.title = stripConfirmed(changes.title ?? task.title);
        }
        if (requestedStatus === 'completed') changes.status = STATUS_DONE;

        const newNotes = patchBody?.summary ?? patchBody?.description;
        if (typeof newNotes === 'string' && newNotes.trim() !== String(task.comments || '').trim()) changes.comments = newNotes.trim();

        let record = task;
        if (Object.keys(changes).length > 0) {
            console.log('[AgencyZoom][updateAppointment] updating', { appointmentId, fields: Object.keys(changes), dueDatetime: changes.dueDatetime });
            try {
                record = await putTask(user, task, changes, 'updateAppointment');
            } catch (error) {
                if (notFound(error)) return failure(GONE_MESSAGE);
                if (shouldRethrow(error)) throw error;
                const detail = agencyZoomError(error);
                return failure(`AgencyZoom did not accept this change${detail ? `: ${detail}` : ''}.`, 'danger');
            }
        }
        return { appointment: mapAppointment(record, user) };
    }

    return { listAppointments, refreshAppointment, createAppointment, updateAppointment, confirmAppointment, cancelAppointment };
}

// The AgencyZoom connector with appointments added (for the gate6 test connector only).
function withAppointments(agencyZoomModule) {
    const helpers = agencyZoomModule.appointmentHelpers;
    if (!helpers) throw new Error('AgencyZoom connector does not export appointmentHelpers');
    return { ...agencyZoomModule, ...createAppointmentInterfaces(helpers) };
}

module.exports = {
    withAppointments,
    createAppointmentInterfaces,
    mapAppointment,
    contactIds,
    parseRange,
    offsetMinutes,
    zoneName,
    settingValue,
    assigneeIdSetting,
    storedTaskIds,
    isMine,
    MAX_STORED_TASK_IDS,
    toAgencyZoomTime,
    fromAgencyZoomTime,
    CONFIRMED_PREFIX
};

export {};
