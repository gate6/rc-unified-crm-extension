// @ts-nocheck
// ServiceTitan appointments for App Connect's Appointment (Event) tab.
//
// Registered ONLY on the gate6 test connectors (see src/index.ts); the production 'servicetitan'
// connector does not expose these interfaces, so App Connect never shows the tab for it.
//
// ServiceTitan model (JPM v2):
//   - Every appointment belongs to a job. App Connect's "new appointment" form has no job, so
//     create adds the appointment to the customer's most recent open job and refuses (with a
//     message) when the customer has none. Jobs are never created from App Connect.
//   - Cancel deletes only that appointment; the job and its other appointments stay.
//   - An appointment has no title: the title shown is "<customer> – Appointment <number>", and
//     the description is the appointment's special instructions (editable).
//   - App Connect statuses are scheduled / confirmed / cancelled. ServiceTitan's Canceled maps to
//     cancelled, a confirmed appointment to confirmed, everything else (Scheduled, Dispatched,
//     Working, Hold, Done) to scheduled; the ServiceTitan status is kept in `serviceTitanStatus`
//     and in the description so agents still see it.
//
// Multi-tenant: an appointment id is "<tenantId>_<appointmentId>" so every later call (refresh,
// update, confirm, cancel) goes back to the tenant the appointment came from.
//
// Endpoint status (verified on the integration tenant, 2026-12-11): list with startsOnOrAfter /
// startsBefore (no `sort` - every sort value is rejected), create without an arrival window,
// PATCH /reschedule (accepts the arrival window), PUT /special-instructions, PUT /confirmation and
// DELETE all work. The open-job lookup (customerId + one jobStatus per request) is the one the
// job-management integration (PR #372) uses.
const moment = require('moment');
const axios = require('axios');
const apiLog = require('../shared/apiLogger');

const appointmentApiClient = axios.create();
apiLog.installErrorInterceptor(appointmentApiClient, 'ServiceTitan');

const DEFAULT_PAST_DAYS = 1;
const DEFAULT_FUTURE_DAYS = 30;
const PAGE_SIZE = 200;
const MAX_PAGES = 5;
// Open job statuses, as in the job-management integration (PR #372, verified on the integration
// tenant). ServiceTitan's `jobStatus` filter takes ONE value, so each status is its own request.
const ACTIVE_JOB_STATUSES = ['Scheduled', 'Dispatched', 'InProgress', 'Hold'];

// The JPM base for a tenant: the integration tenant uses the integration host, like CRM calls.
function getJpmBaseUrl(helpers, tenantId) {
    const crmBase = helpers.getCrmBaseUrl(tenantId) || '';
    if (/\/crm\/v2\/tenant\/?$/.test(crmBase)) {
        return crmBase.replace(/\/crm\/v2\/tenant\/?$/, '/jpm/v2/tenant');
    }
    return process.env.SERVICE_TITAN_JPM_URI;
}

function encodeAppointmentId(tenantId, appointmentId) {
    return `${tenantId}_${appointmentId}`;
}

// "<tenant>_<id>", or a bare id from the primary tenant.
function decodeAppointmentId(helpers, user, value) {
    const raw = String(value ?? '').trim();
    const match = raw.match(/^(\d+)_(\d+)$/);
    if (match && helpers.getTenantIds(user).includes(match[1])) {
        return { tenantId: match[1], appointmentId: match[2] };
    }
    return { tenantId: helpers.getTenantIds(user)[0], appointmentId: raw };
}

function toUtcIso(value) {
    if (!value) return null;
    const parsed = moment.utc(value);
    return parsed.isValid() ? parsed.toISOString() : null;
}

// The time format sent to ServiceTitan: ISO 8601 UTC to the second, e.g. 2026-12-12T07:08:00Z.
function toServiceTitanTime(value) {
    return moment.utc(value).format('YYYY-MM-DDTHH:mm:ss[Z]');
}

function mapStatus(appointment) {
    const status = String(appointment?.status || '').toLowerCase();
    if (status === 'canceled' || status === 'cancelled') return 'cancelled';
    if (appointment?.isConfirmed === true) return 'confirmed';
    return 'scheduled';
}

function mapAppointment({ appointment, tenantId, customerName }) {
    const start = moment.utc(appointment.start);
    const end = moment.utc(appointment.end);
    const durationMinutes = start.isValid() && end.isValid() ? Math.max(0, end.diff(start, 'minutes')) : 0;
    const name = customerName || (appointment.customerId ? `Customer ${appointment.customerId}` : '');
    const number = appointment.appointmentNumber || appointment.id;
    const descriptionLines = [];
    if (appointment.specialInstructions) descriptionLines.push(appointment.specialInstructions);
    if (appointment.status) descriptionLines.push(`ServiceTitan status: ${appointment.status}`);
    if (appointment.arrivalWindowStart && appointment.arrivalWindowEnd) {
        descriptionLines.push(`Arrival window (UTC): ${moment.utc(appointment.arrivalWindowStart).format('YYYY-MM-DD HH:mm')} – ${moment.utc(appointment.arrivalWindowEnd).format('HH:mm')}`);
    }
    const id = encodeAppointmentId(tenantId, appointment.id);
    return {
        id,
        thirdPartyAppointmentId: id,
        title: name ? `${name} – Appointment ${number}` : `Appointment ${number}`,
        description: descriptionLines.join('\n'),
        participantName: name,
        startTimeUtc: start.isValid() ? start.toISOString() : null,
        durationMinutes,
        status: mapStatus(appointment),
        serviceTitanStatus: appointment.status || '',
        jobId: appointment.jobId ? String(appointment.jobId) : '',
        contactId: appointment.customerId ? String(appointment.customerId) : '',
        attendees: appointment.customerId ? [{ id: appointment.customerId, name, type: 'Customer' }] : []
    };
}

// Customer names for a set of ids in one tenant; missing names fall back to "Customer <id>".
async function fetchCustomerNames({ helpers, tenantId, auth, stAppKey, customerIds }) {
    const names = new Map();
    const ids = [...new Set(customerIds.filter(Boolean).map(String))];
    for (let i = 0; i < ids.length; i += 50) {
        const chunk = ids.slice(i, i + 50);
        try {
            const res = await appointmentApiClient.get(`${helpers.getCrmBaseUrl(tenantId)}/${tenantId}/customers`, {
                headers: { Authorization: `Bearer ${auth}`, 'ST-App-Key': stAppKey },
                params: { ids: chunk.join(','), pageSize: chunk.length },
                _operation: 'listAppointments'
            });
            for (const customer of (res.data?.data || [])) {
                if (customer?.id != null && customer?.name) names.set(String(customer.id), customer.name);
            }
        } catch (error) {
            console.warn('[ServiceTitan][appointments] could not read customer names:', error?.response?.status || error.message);
        }
    }
    return names;
}

async function getContext(helpers, user) {
    const auth = await helpers.getRefreshedAuthToken(user);
    const stAppKey = helpers.getPlatformAdditionalInfo(user).st_app_key;
    return { auth, stAppKey };
}

function headers(auth, stAppKey) {
    return { Authorization: `Bearer ${auth}`, 'ST-App-Key': stAppKey, 'Content-Type': 'application/json' };
}

function failure(message, messageType = 'warning') {
    return { successful: false, returnMessage: { message, messageType, ttl: 5000 } };
}

async function getAppointmentRecord({ helpers, tenantId, appointmentId, auth, stAppKey, operation }) {
    const res = await appointmentApiClient.get(`${getJpmBaseUrl(helpers, tenantId)}/${tenantId}/appointments/${appointmentId}`, {
        headers: headers(auth, stAppKey),
        _operation: operation
    });
    return res.data;
}

async function getMappedAppointment({ helpers, tenantId, appointmentId, auth, stAppKey, operation }) {
    const appointment = await getAppointmentRecord({ helpers, tenantId, appointmentId, auth, stAppKey, operation });
    const names = await fetchCustomerNames({ helpers, tenantId, auth, stAppKey, customerIds: [appointment?.customerId] });
    return mapAppointment({ appointment, tenantId, customerName: names.get(String(appointment?.customerId)) });
}

// Every ServiceTitan customer id in the create payload, in the order given (ids, or objects with
// an id). The participant picker sends each matched customer, so there can be several.
function contactIds(payload) {
    const list = payload?.contacts ?? payload?.attendees ?? (payload?.attendee ? [payload.attendee] : []);
    const ids = [];
    for (const entry of (Array.isArray(list) ? list : [list])) {
        const id = String((typeof entry === 'object' ? entry?.id : entry) ?? '').trim();
        if (/^\d+$/.test(id) && !ids.includes(id)) ids.push(id);
    }
    if (ids.length === 0 && /^\d+$/.test(String(payload?.contactId ?? '').trim())) {
        ids.push(String(payload.contactId).trim());
    }
    return ids;
}

// The customer's open jobs (one request per open status), most recently modified first, plus the
// status lookups that failed (so "no open job" and "could not read jobs" can be told apart).
async function fetchOpenJobs({ helpers, tenantId, customerId, auth, stAppKey }) {
    const jpmBase = getJpmBaseUrl(helpers, tenantId);
    const failedLookups = [];
    // One status failing must not cost us the others.
    const responses = await Promise.all(ACTIVE_JOB_STATUSES.map(jobStatus =>
        appointmentApiClient.get(`${jpmBase}/${tenantId}/jobs`, {
            headers: headers(auth, stAppKey),
            params: { customerId, jobStatus, pageSize: 50 },
            _operation: 'createAppointment'
        }).catch(error => {
            const status = error?.response?.status ?? null;
            console.warn(`[ServiceTitan][appointments] ${jobStatus} job lookup failed:`, status || error.message);
            failedLookups.push({ jobStatus, status });
            return null;
        })
    ));
    const seen = new Set();
    const jobs = [];
    const returnedPerStatus = {};
    responses.forEach((res, index) => {
        const rows = res?.data?.data || [];
        if (res) returnedPerStatus[ACTIVE_JOB_STATUSES[index]] = rows.length;
        for (const job of rows) {
            // Recheck the customer: never put an appointment on another customer's job.
            if (job?.id == null || seen.has(job.id) || String(job.customerId) !== String(customerId)) continue;
            seen.add(job.id);
            jobs.push(job);
        }
    });
    jobs.sort((a, b) => moment.utc(b.modifiedOn).valueOf() - moment.utc(a.modifiedOn).valueOf());
    console.log('[ServiceTitan][appointments] open-job lookup', {
        tenantId,
        customerId,
        returnedPerStatus,
        failedLookups,
        openJobs: jobs.map(job => ({ id: job.id, jobNumber: job.jobNumber, jobStatus: job.jobStatus }))
    });
    return { jobs, failedLookups };
}

function createAppointmentInterfaces(helpers) {
    async function listAppointments({ user, range }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        apiLog.logStart('ServiceTitan', 'listAppointments', { range });

        const { auth, stAppKey } = await getContext(helpers, user);
        // Core sends an inclusive calendar-date window { startDate, endDate } (YYYY-MM-DD);
        // startTime/endTime are accepted too. No range: yesterday .. 30 days ahead.
        const rangeStart = range?.startDate ? moment.utc(range.startDate).startOf('day').toISOString() : toUtcIso(range?.startTime);
        const rangeEnd = range?.endDate ? moment.utc(range.endDate).add(1, 'day').startOf('day').toISOString() : toUtcIso(range?.endTime);
        const startsOnOrAfter = rangeStart || moment.utc().subtract(DEFAULT_PAST_DAYS, 'days').startOf('day').toISOString();
        const startsBefore = rangeEnd || moment.utc().add(DEFAULT_FUTURE_DAYS, 'days').endOf('day').toISOString();

        // Each connected tenant in parallel; one failing tenant doesn't hide the others.
        const tenantIds = helpers.getTenantIds(user);
        const perTenant = await Promise.allSettled(tenantIds.map(async tenantId => {
            const records = [];
            for (let page = 1; page <= MAX_PAGES; page++) {
                const res = await appointmentApiClient.get(`${getJpmBaseUrl(helpers, tenantId)}/${tenantId}/appointments`, {
                    headers: headers(auth, stAppKey),
                    // No `sort`: ServiceTitan rejects '+start' / 'start' / 'Start' (400). Sorted below instead.
                    params: { startsOnOrAfter, startsBefore, page, pageSize: PAGE_SIZE },
                    _operation: 'listAppointments'
                });
                records.push(...(res.data?.data || []));
                if (!res.data?.hasMore) break;
            }
            const names = await fetchCustomerNames({ helpers, tenantId, auth, stAppKey, customerIds: records.map(r => r.customerId) });
            return records.map(appointment => mapAppointment({ appointment, tenantId, customerName: names.get(String(appointment.customerId)) }));
        }));

        const failed = perTenant.filter(result => result.status === 'rejected');
        if (failed.length === tenantIds.length && failed.length > 0) {
            const error = failed[0].reason;
            const status = error?.response?.status ?? null;
            apiLog.logFailure('ServiceTitan', 'listAppointments', {
                status,
                url: error?.config?.url,
                params: error?.config?.params,
                responseBody: apiLog.truncate(error?.response?.data),
                message: error?.message
            });
            // A real credential failure (401, or a failed token refresh) still goes to core, which
            // asks the user to reconnect. Any other ServiceTitan 4xx is shown as it is, because
            // core would turn it into a misleading "Authorization error".
            const failedTokenRefresh = error?.config?._operation === 'getRefreshedAuthToken';
            if (status === 401 || failedTokenRefresh || !(status >= 400 && status < 500)) {
                throw error;
            }
            const raw = String(error.response.data?.title || error.response.data?.message || '');
            const detail = raw.replace(/^.*Exception:\s*/, '').trim().replace(/\.+$/, '');
            const hint = status === 403
                ? ' The ServiceTitan app needs Job Planning & Management > Appointments (read) access.'
                : '';
            return failure(`ServiceTitan could not list appointments (HTTP ${status}${detail ? `: ${detail}` : ''}).${hint}`, 'danger');
        }
        const appointments = perTenant
            .filter(result => result.status === 'fulfilled')
            .flatMap(result => result.value)
            .sort((a, b) => moment.utc(a.startTimeUtc).valueOf() - moment.utc(b.startTimeUtc).valueOf());

        apiLog.logSuccess('ServiceTitan', 'listAppointments', { count: appointments.length });
        return { appointments };
    }

    async function refreshAppointment({ user, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        const { tenantId, appointmentId: id } = decodeAppointmentId(helpers, user, appointmentId);
        const { auth, stAppKey } = await getContext(helpers, user);
        const appointment = await getMappedAppointment({ helpers, tenantId, appointmentId: id, auth, stAppKey, operation: 'refreshAppointment' });
        return { appointment };
    }

    async function createAppointment({ user, payload }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        apiLog.logStart('ServiceTitan', 'createAppointment', {});

        const customerIds = contactIds(payload);
        if (customerIds.length === 0) {
            apiLog.logFailure('ServiceTitan', 'createAppointment', { reason: 'no participant' });
            return failure('Please add the ServiceTitan customer this appointment is for.');
        }
        const startIso = toUtcIso(payload?.startTimeUtc ?? payload?.startTime);
        const durationMinutes = Number(payload?.durationMinutes) > 0 ? Number(payload.durationMinutes) : 60;
        if (!startIso) {
            apiLog.logFailure('ServiceTitan', 'createAppointment', { reason: 'no start time', customerIds });
            return failure('Please choose a start time for the appointment.');
        }

        const { auth, stAppKey } = await getContext(helpers, user);
        // The first participant (in order) that has an open job gets the appointment.
        let tenantId;
        let customerId;
        let job = null;
        const blockedLookups = [];
        for (const candidateId of customerIds) {
            const candidateTenant = await helpers.resolveTenantForCustomer({ user, customerId: candidateId, auth, stAppKey, contactInfo: { id: candidateId }, operation: 'createAppointment' });
            const { jobs: openJobs, failedLookups } = await fetchOpenJobs({ helpers, tenantId: candidateTenant, customerId: candidateId, auth, stAppKey });
            if (openJobs.length > 0) {
                tenantId = candidateTenant;
                customerId = candidateId;
                job = openJobs[0];
                break;
            }
            // Every status lookup failed: we don't know whether this customer has a job.
            if (failedLookups.length === ACTIVE_JOB_STATUSES.length) {
                blockedLookups.push({ customerId: candidateId, statuses: failedLookups.map(f => f.status) });
            }
        }
        if (!job) {
            if (blockedLookups.length > 0) {
                const code = blockedLookups[0].statuses.find(Boolean);
                apiLog.logFailure('ServiceTitan', 'createAppointment', { reason: 'job lookup failed', customerIds, blockedLookups });
                const accessHint = code === 401 || code === 403
                    ? ' The ServiceTitan app needs Job Planning & Management > Jobs (read) access.'
                    : ' Please try again.';
                return failure(`Could not read jobs from ServiceTitan${code ? ` (HTTP ${code})` : ''}.${accessHint}`, 'danger');
            }
            apiLog.logFailure('ServiceTitan', 'createAppointment', { reason: 'no open job', customerIds });
            return failure(customerIds.length > 1
                ? 'None of these customers has an open job in ServiceTitan. Create the job in ServiceTitan first, then add the appointment.'
                : 'This customer has no open job in ServiceTitan. Create the job in ServiceTitan first, then add the appointment.');
        }

        const start = moment.utc(startIso);
        const end = start.clone().add(durationMinutes, 'minutes');
        const specialInstructions = [payload?.title, payload?.summary ?? payload?.description].filter(Boolean).join('\n') || undefined;
        // No arrival window: POST /appointments rejects any arrivalWindowStart/End with
        // "PlanStart is invalid; PlanEnd is invalid" (verified on the integration tenant);
        // only PATCH /reschedule accepts one.
        const body = {
            jobId: job.id,
            start: toServiceTitanTime(start),
            end: toServiceTitanTime(end),
            ...(specialInstructions && { specialInstructions })
        };
        console.log('[ServiceTitan][createAppointment] posting appointment', {
            tenantId, customerId, jobNumber: job.jobNumber, receivedStartTimeUtc: payload?.startTimeUtc ?? payload?.startTime, durationMinutes, body
        });
        let res;
        try {
            res = await appointmentApiClient.post(`${getJpmBaseUrl(helpers, tenantId)}/${tenantId}/appointments`, body,
                { headers: headers(auth, stAppKey), _operation: 'createAppointment' });
        } catch (error) {
            // The axios interceptor already logged the request/response bodies (never headers).
            apiLog.logFailure('ServiceTitan', 'createAppointment', {
                reason: 'ServiceTitan rejected the appointment',
                customerId,
                jobId: job.id,
                status: error?.response?.status ?? null,
                responseBody: apiLog.truncate(error?.response?.data)
            });
            if (error?.response?.status === 400) {
                // Show ServiceTitan's validation reason instead of a generic error, e.g.
                // "...ModelValidationException: PlanStart is invalid; PlanEnd is invalid."
                const raw = String(error.response.data?.title || error.response.data?.message || '');
                const detail = raw.replace(/^.*Exception:\s*/, '').trim().replace(/\.+$/, '');
                return failure(`ServiceTitan did not accept this appointment${detail ? `: ${detail}` : ''}. Try another time, or check job ${job.jobNumber || job.id} in ServiceTitan.`, 'danger');
            }
            throw error;
        }

        const created = res.data?.id ? res.data : null;
        const appointment = created
            ? mapAppointment({ appointment: created, tenantId, customerName: (await fetchCustomerNames({ helpers, tenantId, auth, stAppKey, customerIds: [created.customerId || customerId] })).get(String(created.customerId || customerId)) })
            : null;
        apiLog.logSuccess('ServiceTitan', 'createAppointment', {
            customerId, jobId: job.id, appointmentId: created?.id, start: created?.start, end: created?.end, status: res.status
        });
        return {
            appointmentId: appointment?.id ?? (created?.id ? encodeAppointmentId(tenantId, created.id) : ''),
            appointment,
            returnMessage: { message: `Appointment added to job ${job.jobNumber || job.id}.`, messageType: 'success', ttl: 3000 }
        };
    }

    async function updateAppointment({ user, appointmentId, patchBody }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        const { tenantId, appointmentId: id } = decodeAppointmentId(helpers, user, appointmentId);
        const { auth, stAppKey } = await getContext(helpers, user);
        const base = `${getJpmBaseUrl(helpers, tenantId)}/${tenantId}/appointments/${id}`;
        const current = await getAppointmentRecord({ helpers, tenantId, appointmentId: id, auth, stAppKey, operation: 'updateAppointment' });

        const newStartIso = toUtcIso(patchBody?.startTimeUtc ?? patchBody?.startTime);
        const newDuration = Number(patchBody?.durationMinutes) > 0 ? Number(patchBody.durationMinutes) : null;
        if (newStartIso || newDuration) {
            const oldStart = moment.utc(current.start);
            const oldEnd = moment.utc(current.end);
            const start = newStartIso ? moment.utc(newStartIso) : oldStart.clone();
            const end = start.clone().add(newDuration ?? Math.max(1, oldEnd.diff(oldStart, 'minutes')), 'minutes');
            // Keep the arrival window where it was relative to the start.
            const shiftMs = start.valueOf() - oldStart.valueOf();
            const shift = (value) => toServiceTitanTime(value ? moment.utc(value).add(shiftMs, 'ms') : start);
            const changed = start.valueOf() !== oldStart.valueOf() || end.valueOf() !== oldEnd.valueOf();
            if (changed) {
                const body = {
                    start: toServiceTitanTime(start),
                    end: toServiceTitanTime(end),
                    arrivalWindowStart: shift(current.arrivalWindowStart),
                    arrivalWindowEnd: current.arrivalWindowEnd ? shift(current.arrivalWindowEnd) : toServiceTitanTime(end)
                };
                console.log('[ServiceTitan][updateAppointment] rescheduling', { tenantId, appointmentId: id, body });
                await appointmentApiClient.patch(`${base}/reschedule`, body, { headers: headers(auth, stAppKey), _operation: 'updateAppointment' });
            }
        }

        const newInstructions = patchBody?.summary ?? patchBody?.description;
        if (typeof newInstructions === 'string' && newInstructions !== (current.specialInstructions || '')) {
            await appointmentApiClient.put(`${base}/special-instructions`, { specialInstructions: newInstructions }, {
                headers: headers(auth, stAppKey),
                _operation: 'updateAppointment'
            });
        }

        const appointment = await getMappedAppointment({ helpers, tenantId, appointmentId: id, auth, stAppKey, operation: 'updateAppointment' });
        return { appointment };
    }

    async function confirmAppointment({ user, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        const { tenantId, appointmentId: id } = decodeAppointmentId(helpers, user, appointmentId);
        const { auth, stAppKey } = await getContext(helpers, user);
        await appointmentApiClient.put(`${getJpmBaseUrl(helpers, tenantId)}/${tenantId}/appointments/${id}/confirmation`, {}, {
            headers: headers(auth, stAppKey),
            _operation: 'confirmAppointment'
        });
        const appointment = await getMappedAppointment({ helpers, tenantId, appointmentId: id, auth, stAppKey, operation: 'confirmAppointment' });
        return {
            successful: true,
            appointment,
            returnMessage: { message: 'Appointment confirmed.', messageType: 'success', ttl: 3000 }
        };
    }

    async function cancelAppointment({ user, appointmentId }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        const { tenantId, appointmentId: id } = decodeAppointmentId(helpers, user, appointmentId);
        const { auth, stAppKey } = await getContext(helpers, user);
        try {
            await appointmentApiClient.delete(`${getJpmBaseUrl(helpers, tenantId)}/${tenantId}/appointments/${id}`, {
                headers: headers(auth, stAppKey),
                _operation: 'cancelAppointment'
            });
        } catch (error) {
            const status = error?.response?.status;
            if (status === 400 || status === 409) {
                // Typically the job's only appointment: ServiceTitan keeps at least one per job.
                const detail = error?.response?.data?.title || error?.response?.data?.message || '';
                return failure(`ServiceTitan did not remove this appointment${detail ? `: ${detail}` : ''}. If it is the job's only appointment, cancel or reschedule the job in ServiceTitan.`);
            }
            throw error;
        }
        return {
            successful: true,
            returnMessage: { message: 'Appointment removed from the job in ServiceTitan.', messageType: 'success', ttl: 3000 }
        };
    }

    return { listAppointments, refreshAppointment, createAppointment, updateAppointment, confirmAppointment, cancelAppointment };
}

// The ServiceTitan connector with appointments added (for the gate6 test connectors only).
function withAppointments(serviceTitanModule) {
    const helpers = serviceTitanModule.appointmentHelpers;
    if (!helpers) {
        throw new Error('ServiceTitan connector does not export appointmentHelpers');
    }
    return { ...serviceTitanModule, ...createAppointmentInterfaces(helpers) };
}

module.exports = {
    withAppointments,
    createAppointmentInterfaces,
    mapAppointment,
    decodeAppointmentId,
    getJpmBaseUrl
};

export {};
