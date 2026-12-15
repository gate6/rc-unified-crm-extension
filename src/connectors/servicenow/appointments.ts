// @ts-nocheck
// ServiceNow appointments for App Connect's Appointment (Event) tab.
//
// Registered ONLY on the gate6 test connector (see src/index.ts); the production 'servicenow'
// connector does not expose these interfaces, so App Connect never shows the tab for it.
//
// ServiceNow model (Customer Service Management, table sn_customerservice_appointment, which
// extends task_activity):
//   - Every appointment belongs to a task (`task` is mandatory). App Connect's "new appointment"
//     form has no case, so create adds the appointment to the contact's most recently updated
//     open case (sn_customerservice_case, active=true, contact=<contact>) and refuses (with a
//     message) when the contact has none. Cases are never created from App Connect.
//   - Fields used: subject (title), message (notes, HTML), start / end (UTC), state
//     (ready | cancelled; read-only through the API), to_users (the participant contacts;
//     customer_contact extends sys_user).
//   - Cancel never deletes: it sets State to Cancelled, or, where ServiceNow refuses or ignores
//     that, marks the subject "[Cancelled] " (see cancelAppointment). The record stays on the
//     case either way. One cancelled
//     in ServiceNow's own UI (State = Cancelled) counts as cancelled too. Cancelled appointments
//     are not listed (refresh still returns them, with status cancelled).
//   - There is no "confirmed" state, so confirm prefixes the subject with "[Confirmed] ". That
//     prefix is how a confirmed appointment is recognised; edits keep it.
//   - App Connect statuses: state cancelled -> cancelled, "[Confirmed] " subject -> confirmed,
//     anything else -> scheduled.
//
// Times: the Table API reads and writes glide_date_time values as UTC "YYYY-MM-DD HH:mm:ss" when
// sysparm_display_value / sysparm_input_display_value are off for that value. Reads use
// sysparm_display_value=all, so every field is { value (internal, UTC), display_value }.
//
// Verified against dev394876 (2026-12-11, read-only): Field Service Management and Appointment
// Booking are inactive there; Customer Service is active and provides this table.
const moment = require('moment');
const axios = require('axios');
const apiLog = require('../shared/apiLogger');

const appointmentApiClient = axios.create();
apiLog.installErrorInterceptor(appointmentApiClient, 'ServiceNow');

const APPOINTMENT_TABLE = 'sn_customerservice_appointment';
const CASE_TABLE = 'sn_customerservice_case';
const CONFIRMED_PREFIX = '[Confirmed] ';
const CANCELLED_PREFIX = '[Cancelled] ';
const APPOINTMENT_FIELDS = 'sys_id,number,subject,message,start,end,state,task,to_users';
const SN_TIME_FORMAT = 'YYYY-MM-DD HH:mm:ss';
const DEFAULT_PAST_DAYS = 1;
const DEFAULT_FUTURE_DAYS = 30;
const PAGE_SIZE = 200;
const MAX_PAGES = 5;

function getHostname(user) {
    const raw = String(user?.dataValues?.hostname || user?.hostname || '').trim();
    return raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

function tableUrl(user, table, sysId) {
    return `https://${getHostname(user)}/api/now/table/${table}${sysId ? `/${sysId}` : ''}`;
}

function headers(authHeader) {
    return { Authorization: authHeader, Accept: 'application/json', 'Content-Type': 'application/json' };
}

function failure(message, messageType = 'warning') {
    return { successful: false, returnMessage: { message, messageType, ttl: 5000 } };
}

// A field read with sysparm_display_value=all is { value, display_value }; plain values pass through.
function valueOf(field) {
    return field && typeof field === 'object' ? (field.value ?? '') : (field ?? '');
}

function displayOf(field) {
    return field && typeof field === 'object' ? (field.display_value ?? field.value ?? '') : (field ?? '');
}

function toUtcIso(value) {
    if (!value) return null;
    const parsed = moment.utc(value);
    return parsed.isValid() ? parsed.toISOString() : null;
}

// ServiceNow internal date-time (UTC).
function toServiceNowTime(value) {
    return moment.utc(value).format(SN_TIME_FORMAT);
}

function fromServiceNowTime(value) {
    const parsed = moment.utc(String(value || ''), SN_TIME_FORMAT, true);
    return parsed.isValid() ? parsed : null;
}

function escapeHtml(text) {
    return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// `message` is an HTML field: plain text goes in with <br> line breaks and comes back out as text.
function textToHtml(text) {
    return escapeHtml(text).replace(/\r?\n/g, '<br>');
}

function htmlToText(html) {
    return String(html || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>\s*<p[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&')
        .trim();
}

// The description shown in App Connect ends with a "ServiceNow case: CS..." line that is added
// for display only. The extension sends the description back on edit, so that line is removed
// before the notes are compared or saved; otherwise it would pile up in `message` on every edit.
const CASE_LINE_PATTERN = /^[ \t]*ServiceNow case:[^\n]*$/gm;

function notesFromClient(text) {
    if (typeof text !== 'string') return text;
    return text.replace(/\r\n/g, '\n').replace(CASE_LINE_PATTERN, '').replace(/\n+$/, '').trim();
}

// The status a subject prefix records ('confirmed' | 'cancelled'), or null.
function subjectStatus(subject) {
    const text = String(subject || '');
    if (text.startsWith(CANCELLED_PREFIX)) return 'cancelled';
    if (text.startsWith(CONFIRMED_PREFIX)) return 'confirmed';
    return null;
}

// The subject without its status prefix(es), i.e. the title.
function stripStatus(subject) {
    let text = String(subject || '');
    for (let changed = true; changed;) {
        changed = false;
        for (const prefix of [CANCELLED_PREFIX, CONFIRMED_PREFIX]) {
            if (text.startsWith(prefix)) { text = text.slice(prefix.length); changed = true; }
        }
    }
    return text;
}

function withStatus(title, status) {
    const prefix = status === 'cancelled' ? CANCELLED_PREFIX : status === 'confirmed' ? CONFIRMED_PREFIX : '';
    return `${prefix}${title}`;
}

// The Cancelled choice of task_activity.state (sys_choice name=task_activity, element=state;
// dev394876 shows "ready" for Ready and "cancelled" for Cancelled).
const STATE_CANCELLED = 'cancelled';

function stateIsCancelled(record) {
    return String(valueOf(record?.state)).toLowerCase() === STATE_CANCELLED;
}

function isCancelled(record) {
    return stateIsCancelled(record) || subjectStatus(valueOf(record?.subject)) === 'cancelled';
}

function mapStatus(record) {
    if (isCancelled(record)) return 'cancelled';
    if (subjectStatus(valueOf(record?.subject)) === 'confirmed') return 'confirmed';
    return 'scheduled';
}

function mapAppointment(record) {
    const id = String(valueOf(record.sys_id));
    const number = displayOf(record.number) || id;
    const start = fromServiceNowTime(valueOf(record.start));
    const end = fromServiceNowTime(valueOf(record.end));
    const durationMinutes = start && end ? Math.max(0, end.diff(start, 'minutes')) : 0;

    const userIds = String(valueOf(record.to_users) || '').split(',').map(s => s.trim()).filter(Boolean);
    const userNames = String(displayOf(record.to_users) || '').split(',').map(s => s.trim());
    const attendees = userIds.map((userId, index) => ({ id: userId, name: userNames[index] || '', type: 'Contact' }));
    const participantName = attendees[0]?.name || '';

    const caseNumber = displayOf(record.task);
    const notes = htmlToText(valueOf(record.message));
    const descriptionLines = [];
    if (notes) descriptionLines.push(notes);
    if (caseNumber) descriptionLines.push(`ServiceNow case: ${caseNumber}`);

    const subject = stripStatus(valueOf(record.subject));
    return {
        id,
        thirdPartyAppointmentId: id,
        title: subject || (participantName ? `${participantName} – Appointment ${number}` : `Appointment ${number}`),
        description: descriptionLines.join('\n'),
        notes,
        participantName,
        startTimeUtc: start ? start.toISOString() : null,
        durationMinutes,
        status: mapStatus(record),
        serviceNowState: displayOf(record.state) || '',
        appointmentNumber: number,
        caseId: String(valueOf(record.task) || ''),
        caseNumber: caseNumber || '',
        contactId: attendees[0]?.id || '',
        attendees
    };
}

// Every ServiceNow contact sys_id in the create payload, in the order given (ids, or objects with
// an id). The participant picker sends each matched contact, so there can be several.
function contactIds(payload) {
    const list = payload?.contacts ?? payload?.attendees ?? (payload?.attendee ? [payload.attendee] : []);
    const ids = [];
    const isSysId = (value) => /^[0-9a-f]{32}$/i.test(value);
    for (const entry of (Array.isArray(list) ? list : [list])) {
        const id = String((typeof entry === 'object' ? entry?.id : entry) ?? '').trim();
        if (isSysId(id) && !ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0 && isSysId(String(payload?.contactId ?? '').trim())) {
        ids.push(String(payload.contactId).trim());
    }
    return ids;
}

// ServiceNow's own error text, e.g. { error: { message, detail } }.
function serviceNowError(error) {
    const data = error?.response?.data;
    const message = data?.error?.message || data?.message || '';
    const detail = data?.error?.detail || '';
    return [message, detail].filter(Boolean).join(': ').trim().replace(/\.+$/, '');
}

// A credential failure (401) goes to core, which asks the user to reconnect; so does anything
// that is not a 4xx. Other 4xx answers are shown as ServiceNow worded them.
function shouldRethrow(error) {
    const status = error?.response?.status;
    return status === 401 || !(status >= 400 && status < 500);
}

async function getRecord({ user, authHeader, appointmentId, operation }) {
    const res = await appointmentApiClient.get(tableUrl(user, APPOINTMENT_TABLE, appointmentId), {
        headers: headers(authHeader),
        params: { sysparm_display_value: 'all', sysparm_exclude_reference_link: true, sysparm_fields: APPOINTMENT_FIELDS },
        _operation: operation
    });
    return res.data?.result;
}

async function patchRecord({ user, authHeader, appointmentId, body, operation }) {
    const res = await appointmentApiClient.patch(tableUrl(user, APPOINTMENT_TABLE, appointmentId), body, {
        headers: headers(authHeader),
        params: { sysparm_display_value: 'all', sysparm_exclude_reference_link: true, sysparm_fields: APPOINTMENT_FIELDS },
        _operation: operation
    });
    return res.data?.result;
}

// The contact's most recently updated open case, or null. `failed` is set when ServiceNow
// refused the lookup, so "no open case" and "could not read cases" can be told apart.
async function findOpenCase({ user, authHeader, contactId }) {
    try {
        const res = await appointmentApiClient.get(tableUrl(user, CASE_TABLE), {
            headers: headers(authHeader),
            params: {
                sysparm_query: `active=true^contact=${contactId}^ORDERBYDESCsys_updated_on`,
                sysparm_fields: 'sys_id,number,contact',
                sysparm_limit: 1
            },
            _operation: 'createAppointment'
        });
        const found = (res.data?.result || [])[0];
        // Recheck the contact: never put an appointment on another contact's case.
        if (found && String(valueOf(found.contact)) === contactId) {
            return { serviceCase: { sysId: String(valueOf(found.sys_id)), number: String(valueOf(found.number)) }, failed: null };
        }
        return { serviceCase: null, failed: null };
    } catch (error) {
        if (error?.response?.status === 401) throw error;
        const status = error?.response?.status ?? null;
        console.warn('[ServiceNow][appointments] open-case lookup failed:', status || error.message);
        return { serviceCase: null, failed: { status, detail: serviceNowError(error) } };
    }
}

// The list range arrives as a query parameter: an object ({ startDate, endDate } or
// { startTime, endTime }), a JSON string of one, or a named filter as the MCP tool uses
// (upcoming / today / past / all). Anything else means "no range" (the default window).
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

// 404 on an appointment id: it was deleted in ServiceNow (or never existed).
function notFound(error) {
    return error?.response?.status === 404;
}

const GONE_MESSAGE = 'This appointment no longer exists in ServiceNow.';
const CANCEL_MESSAGE = 'Appointment cancelled in ServiceNow. It stays on the case.';

function createAppointmentInterfaces(helpers) {
    async function listAppointments({ user, authHeader, range: rawRange }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        apiLog.logStart('ServiceNow', 'listAppointments', { range: rawRange });
        const range = parseRange(rawRange);

        // Core sends an inclusive calendar-date window { startDate, endDate } (YYYY-MM-DD);
        // startTime/endTime are accepted too. No range: yesterday .. 30 days ahead.
        const rangeStart = range?.startDate ? moment.utc(range.startDate).startOf('day') : (toUtcIso(range?.startTime) ? moment.utc(range.startTime) : null);
        const rangeEnd = range?.endDate ? moment.utc(range.endDate).add(1, 'day').startOf('day') : (toUtcIso(range?.endTime) ? moment.utc(range.endTime) : null);
        const from = rangeStart || moment.utc().subtract(DEFAULT_PAST_DAYS, 'days').startOf('day');
        const to = rangeEnd || moment.utc().add(DEFAULT_FUTURE_DAYS, 'days').endOf('day');

        // The encoded query is widened by a day on each side, because ServiceNow may read literal
        // dates in the API user's time zone; the exact UTC window is applied below.
        const query = `start>=${toServiceNowTime(from.clone().subtract(1, 'day'))}^start<${toServiceNowTime(to.clone().add(1, 'day'))}^ORDERBYstart`;
        const records = [];
        try {
            for (let page = 0; page < MAX_PAGES; page++) {
                const res = await appointmentApiClient.get(tableUrl(user, APPOINTMENT_TABLE), {
                    headers: headers(authHeader),
                    params: {
                        sysparm_query: query,
                        sysparm_display_value: 'all',
                        sysparm_exclude_reference_link: true,
                        sysparm_fields: APPOINTMENT_FIELDS,
                        sysparm_limit: PAGE_SIZE,
                        sysparm_offset: page * PAGE_SIZE
                    },
                    _operation: 'listAppointments'
                });
                const rows = res.data?.result || [];
                records.push(...rows);
                if (rows.length < PAGE_SIZE) break;
            }
        } catch (error) {
            const status = error?.response?.status ?? null;
            apiLog.logFailure('ServiceNow', 'listAppointments', {
                status,
                url: error?.config?.url,
                responseBody: apiLog.truncate(error?.response?.data),
                message: error?.message
            });
            if (shouldRethrow(error)) throw error;
            const detail = serviceNowError(error);
            const hint = status === 403 || /invalid table/i.test(detail)
                ? ' The ServiceNow user needs read access to Customer Service appointments (sn_customerservice_appointment).'
                : '';
            return failure(`ServiceNow could not list appointments (HTTP ${status}${detail ? `: ${detail}` : ''}).${hint}`, 'danger');
        }

        // Cancelled appointments are left out, as they are for ServiceTitan (where cancel deletes):
        // the extension's list shows every status the same way, so they would look live.
        const appointments = records
            .filter(record => !isCancelled(record))
            .map(mapAppointment)
            .filter(a => {
                const t = moment.utc(a.startTimeUtc);
                return a.startTimeUtc && t.valueOf() >= from.valueOf() && t.valueOf() < to.valueOf();
            })
            .sort((a, b) => moment.utc(a.startTimeUtc).valueOf() - moment.utc(b.startTimeUtc).valueOf());

        apiLog.logSuccess('ServiceNow', 'listAppointments', { count: appointments.length });
        return { appointments };
    }

    async function refreshAppointment({ user, authHeader, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        try {
            const record = await getRecord({ user, authHeader, appointmentId, operation: 'refreshAppointment' });
            return { appointment: mapAppointment(record) };
        } catch (error) {
            if (notFound(error)) return failure(GONE_MESSAGE);
            throw error;
        }
    }

    async function createAppointment({ user, authHeader, payload }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        apiLog.logStart('ServiceNow', 'createAppointment', {});

        const ids = contactIds(payload);
        if (ids.length === 0) {
            apiLog.logFailure('ServiceNow', 'createAppointment', { reason: 'no participant' });
            return failure('Please add the ServiceNow contact this appointment is for.');
        }
        const startIso = toUtcIso(payload?.startTimeUtc ?? payload?.startTime);
        const durationMinutes = Number(payload?.durationMinutes) > 0 ? Number(payload.durationMinutes) : 60;
        if (!startIso) {
            apiLog.logFailure('ServiceNow', 'createAppointment', { reason: 'no start time', contactIds: ids });
            return failure('Please choose a start time for the appointment.');
        }

        // The first participant (in order) that has an open case gets the appointment.
        let serviceCase = null;
        let contactId = null;
        const failedLookups = [];
        for (const candidateId of ids) {
            const lookup = await findOpenCase({ user, authHeader, contactId: candidateId });
            if (lookup.serviceCase) {
                serviceCase = lookup.serviceCase;
                contactId = candidateId;
                break;
            }
            if (lookup.failed) failedLookups.push({ contactId: candidateId, ...lookup.failed });
        }
        if (!serviceCase) {
            if (failedLookups.length === ids.length) {
                const { status, detail } = failedLookups[0];
                apiLog.logFailure('ServiceNow', 'createAppointment', { reason: 'case lookup failed', contactIds: ids, failedLookups });
                const accessHint = status === 403
                    ? ' The ServiceNow user needs read access to Customer Service cases.'
                    : ' Please try again.';
                return failure(`Could not read cases from ServiceNow${status ? ` (HTTP ${status}${detail ? `: ${detail}` : ''})` : ''}.${accessHint}`, 'danger');
            }
            apiLog.logFailure('ServiceNow', 'createAppointment', { reason: 'no open case', contactIds: ids });
            return failure(ids.length > 1
                ? 'None of these contacts has an open case in ServiceNow. Open a case in ServiceNow first, then add the appointment.'
                : 'This contact has no open case in ServiceNow. Open a case in ServiceNow first, then add the appointment.');
        }

        const start = moment.utc(startIso);
        const end = start.clone().add(durationMinutes, 'minutes');
        const notes = notesFromClient(payload?.summary ?? payload?.description);
        const body = {
            task: serviceCase.sysId,
            type: 'appointment',
            state: 'ready',
            subject: String(payload?.title || '').trim() || 'Appointment',
            start: toServiceNowTime(start),
            end: toServiceNowTime(end),
            to_users: ids.join(','),
            ...(typeof notes === 'string' && notes.trim() && { message: textToHtml(notes) })
        };
        console.log('[ServiceNow][createAppointment] posting appointment', {
            caseNumber: serviceCase.number, contactId, receivedStartTimeUtc: payload?.startTimeUtc ?? payload?.startTime, durationMinutes, start: body.start, end: body.end
        });
        let created;
        try {
            const res = await appointmentApiClient.post(tableUrl(user, APPOINTMENT_TABLE), body, {
                headers: headers(authHeader),
                params: { sysparm_display_value: 'all', sysparm_exclude_reference_link: true, sysparm_fields: APPOINTMENT_FIELDS },
                _operation: 'createAppointment'
            });
            created = res.data?.result;
        } catch (error) {
            apiLog.logFailure('ServiceNow', 'createAppointment', {
                reason: 'ServiceNow rejected the appointment',
                contactId,
                caseNumber: serviceCase.number,
                status: error?.response?.status ?? null,
                responseBody: apiLog.truncate(error?.response?.data)
            });
            if (shouldRethrow(error)) throw error;
            const detail = serviceNowError(error);
            return failure(`ServiceNow did not accept this appointment${detail ? `: ${detail}` : ''}. Check case ${serviceCase.number} in ServiceNow.`, 'danger');
        }

        const appointment = created ? mapAppointment(created) : null;
        apiLog.logSuccess('ServiceNow', 'createAppointment', {
            contactId, caseNumber: serviceCase.number, appointmentId: appointment?.id, start: appointment?.startTimeUtc
        });
        return {
            appointmentId: appointment?.id ?? '',
            appointment,
            returnMessage: { message: `Appointment added to case ${serviceCase.number}.`, messageType: 'success', ttl: 3000 }
        };
    }

    async function confirmAppointment({ user, authHeader, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        try {
            const current = await getRecord({ user, authHeader, appointmentId, operation: 'confirmAppointment' });
            if (isCancelled(current)) {
                return failure('This appointment is cancelled in ServiceNow, so it cannot be confirmed.');
            }
            const subject = valueOf(current.subject);
            const record = subjectStatus(subject) === 'confirmed'
                ? current
                : await patchRecord({ user, authHeader, appointmentId, body: { subject: withStatus(stripStatus(subject), 'confirmed') }, operation: 'confirmAppointment' });
            return {
                successful: true,
                appointment: mapAppointment(record),
                returnMessage: { message: 'Appointment confirmed.', messageType: 'success', ttl: 3000 }
            };
        } catch (error) {
            if (notFound(error)) return failure(GONE_MESSAGE);
            throw error;
        }
    }

    // Cancel never deletes: the appointment stays on the case.
    //   1. PATCH state to Cancelled, and check what ServiceNow stored.
    //   2. If that is refused (403/400) or not stored, mark the subject "[Cancelled] " instead.
    //      On dev394876 (2026-12-11) State is read-only through the Table API (task_activity.state
    //      dictionary), so the PATCH answered 200 and changed nothing; there step 2 is what applies.
    // Either way the appointment lists as cancelled (left out of listAppointments).
    async function cancelAppointment({ user, authHeader, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        let current;
        try {
            current = await getRecord({ user, authHeader, appointmentId, operation: 'cancelAppointment' });
        } catch (error) {
            if (!notFound(error)) throw error;
            // Already gone (deleted in ServiceNow, or cancelled twice): nothing left to cancel.
            return {
                successful: true,
                returnMessage: { message: 'Appointment was already removed from ServiceNow.', messageType: 'success', ttl: 3000 }
            };
        }
        if (isCancelled(current)) {
            return {
                successful: true,
                appointment: mapAppointment(current),
                returnMessage: { message: 'Appointment was already cancelled.', messageType: 'success', ttl: 3000 }
            };
        }

        const cancelled = (record) => ({
            successful: true,
            appointment: mapAppointment(record),
            returnMessage: { message: CANCEL_MESSAGE, messageType: 'success', ttl: 3000 }
        });

        try {
            const record = await patchRecord({ user, authHeader, appointmentId, body: { state: STATE_CANCELLED }, operation: 'cancelAppointment' });
            if (stateIsCancelled(record)) return cancelled(record);
            console.log('[ServiceNow][cancelAppointment] state not stored (read-only); marking the subject cancelled instead', { appointmentId, state: valueOf(record?.state) });
        } catch (error) {
            if (notFound(error)) {
                return {
                    successful: true,
                    returnMessage: { message: 'Appointment was already removed from ServiceNow.', messageType: 'success', ttl: 3000 }
                };
            }
            const status = error?.response?.status;
            if (status !== 403 && status !== 400) {
                if (shouldRethrow(error)) throw error;
                const detail = serviceNowError(error);
                return failure(`ServiceNow did not cancel this appointment${detail ? `: ${detail}` : ''}.`);
            }
            console.log('[ServiceNow][cancelAppointment] state change refused; marking the subject cancelled instead', { appointmentId, status });
        }

        try {
            const record = await patchRecord({
                user,
                authHeader,
                appointmentId,
                body: { subject: withStatus(stripStatus(valueOf(current.subject)), 'cancelled') },
                operation: 'cancelAppointment'
            });
            // Never report a cancel that ServiceNow did not store.
            if (!isCancelled(record)) {
                return failure('ServiceNow did not save the cancellation. Please cancel the appointment in ServiceNow.', 'danger');
            }
            return cancelled(record);
        } catch (error) {
            if (shouldRethrow(error)) throw error;
            const detail = serviceNowError(error);
            return failure(`ServiceNow did not cancel this appointment${detail ? `: ${detail}` : ''}.`);
        }
    }

    async function updateAppointment({ user, authHeader, appointmentId, patchBody }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;

        // The core /status route sends { status } through this function.
        const requestedStatus = String(patchBody?.status || '').trim().toLowerCase();
        if (requestedStatus === 'cancelled' || requestedStatus === 'canceled') {
            return cancelAppointment({ user, authHeader, appointmentId });
        }
        if (requestedStatus === 'confirmed') {
            return confirmAppointment({ user, authHeader, appointmentId });
        }

        let current;
        try {
            current = await getRecord({ user, authHeader, appointmentId, operation: 'updateAppointment' });
        } catch (error) {
            if (notFound(error)) return failure(GONE_MESSAGE);
            throw error;
        }
        const body = {};

        const newStartIso = toUtcIso(patchBody?.startTimeUtc ?? patchBody?.startTime);
        const newDuration = Number(patchBody?.durationMinutes) > 0 ? Number(patchBody.durationMinutes) : null;
        if (newStartIso || newDuration) {
            const oldStart = fromServiceNowTime(valueOf(current.start));
            const oldEnd = fromServiceNowTime(valueOf(current.end));
            const start = newStartIso ? moment.utc(newStartIso) : (oldStart ? oldStart.clone() : null);
            if (start) {
                const oldDuration = oldStart && oldEnd ? Math.max(1, oldEnd.diff(oldStart, 'minutes')) : 60;
                const end = start.clone().add(newDuration ?? oldDuration, 'minutes');
                if (!oldStart || start.valueOf() !== oldStart.valueOf()) body.start = toServiceNowTime(start);
                if (!oldEnd || end.valueOf() !== oldEnd.valueOf()) body.end = toServiceNowTime(end);
            }
        }

        // Unlike ServiceTitan, a ServiceNow appointment has a subject: the title is stored. A
        // confirmed or cancelled appointment keeps its "[Confirmed] " / "[Cancelled] " prefix.
        const currentSubject = valueOf(current.subject);
        if (typeof patchBody?.title === 'string' && patchBody.title.trim() && patchBody.title.trim() !== stripStatus(currentSubject)) {
            body.subject = withStatus(patchBody.title.trim(), subjectStatus(currentSubject));
        }
        if (requestedStatus === 'scheduled') {
            const base = body.subject ?? currentSubject;
            if (subjectStatus(base)) body.subject = stripStatus(base);
        }

        const newNotes = notesFromClient(patchBody?.summary ?? patchBody?.description);
        if (typeof newNotes === 'string' && newNotes !== htmlToText(valueOf(current.message))) {
            body.message = textToHtml(newNotes);
        }

        let record = current;
        if (Object.keys(body).length > 0) {
            console.log('[ServiceNow][updateAppointment] updating', { appointmentId, fields: Object.keys(body), start: body.start, end: body.end });
            try {
                record = await patchRecord({ user, authHeader, appointmentId, body, operation: 'updateAppointment' });
            } catch (error) {
                if (shouldRethrow(error)) throw error;
                const detail = serviceNowError(error);
                return failure(`ServiceNow did not accept this change${detail ? `: ${detail}` : ''}.`, 'danger');
            }
        }
        return { appointment: mapAppointment(record) };
    }

    return { listAppointments, refreshAppointment, createAppointment, updateAppointment, confirmAppointment, cancelAppointment };
}

// The ServiceNow connector with appointments added (for the gate6 test connector only).
function withAppointments(serviceNowModule) {
    const helpers = serviceNowModule.appointmentHelpers;
    if (!helpers) {
        throw new Error('ServiceNow connector does not export appointmentHelpers');
    }
    return { ...serviceNowModule, ...createAppointmentInterfaces(helpers) };
}

module.exports = {
    withAppointments,
    createAppointmentInterfaces,
    mapAppointment,
    contactIds,
    textToHtml,
    htmlToText,
    notesFromClient,
    parseRange,
    CONFIRMED_PREFIX,
    CANCELLED_PREFIX
};

export {};
