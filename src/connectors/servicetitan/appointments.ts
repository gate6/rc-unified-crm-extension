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
// Endpoint status: GET/POST/DELETE /appointments and /appointments/{id}, and the appointment
// fields, are confirmed against a published ServiceTitan client. The list filters
// (customerId, startsOnOrAfter, startsBefore), /reschedule, /special-instructions, /confirmation
// and the jobs filter (customerId, sort) follow ServiceTitan's JPM v2 naming but are NOT yet
// verified: check them on the integration tenant before this goes to production.
const moment = require('moment');
const axios = require('axios');
const apiLog = require('../shared/apiLogger');

const appointmentApiClient = axios.create();
apiLog.installErrorInterceptor(appointmentApiClient, 'ServiceTitan');

const DEFAULT_PAST_DAYS = 1;
const DEFAULT_FUTURE_DAYS = 30;
const PAGE_SIZE = 200;
const MAX_PAGES = 5;
const CLOSED_JOB_STATUSES = ['completed', 'canceled', 'cancelled'];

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

// First contact id from the create payload (ids, or objects with an id).
function firstContactId(payload) {
    const list = payload?.contacts ?? payload?.attendees ?? (payload?.attendee ? [payload.attendee] : []);
    for (const entry of (Array.isArray(list) ? list : [list])) {
        const id = typeof entry === 'object' ? entry?.id : entry;
        if (id !== undefined && id !== null && String(id).trim() && /^\d+$/.test(String(id).trim())) {
            return String(id).trim();
        }
    }
    return payload?.contactId ? String(payload.contactId) : null;
}

// The customer's most recently modified job that is not completed or cancelled.
async function findOpenJob({ helpers, tenantId, customerId, auth, stAppKey }) {
    const res = await appointmentApiClient.get(`${getJpmBaseUrl(helpers, tenantId)}/${tenantId}/jobs`, {
        headers: headers(auth, stAppKey),
        params: { customerId, pageSize: 50, sort: '-modifiedOn' },
        _operation: 'createAppointment'
    });
    const jobs = (res.data?.data || [])
        // Recheck the customer: never put an appointment on another customer's job.
        .filter(job => String(job?.customerId) === String(customerId))
        .filter(job => !CLOSED_JOB_STATUSES.includes(String(job?.jobStatus || '').toLowerCase()))
        .sort((a, b) => moment.utc(b.modifiedOn).valueOf() - moment.utc(a.modifiedOn).valueOf());
    return jobs[0] || null;
}

function createAppointmentInterfaces(helpers) {
    async function listAppointments({ user, range }) {
        const licenseError = await helpers.validateLicenseOrFail(user);
        if (licenseError) return licenseError;
        apiLog.logStart('ServiceTitan', 'listAppointments', { range });

        const { auth, stAppKey } = await getContext(helpers, user);
        const startsOnOrAfter = toUtcIso(range?.startTime) || moment.utc().subtract(DEFAULT_PAST_DAYS, 'days').startOf('day').toISOString();
        const startsBefore = toUtcIso(range?.endTime) || moment.utc().add(DEFAULT_FUTURE_DAYS, 'days').endOf('day').toISOString();

        // Each connected tenant in parallel; one failing tenant doesn't hide the others.
        const tenantIds = helpers.getTenantIds(user);
        const perTenant = await Promise.allSettled(tenantIds.map(async tenantId => {
            const records = [];
            for (let page = 1; page <= MAX_PAGES; page++) {
                const res = await appointmentApiClient.get(`${getJpmBaseUrl(helpers, tenantId)}/${tenantId}/appointments`, {
                    headers: headers(auth, stAppKey),
                    params: { startsOnOrAfter, startsBefore, page, pageSize: PAGE_SIZE, sort: '+start' },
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
            throw failed[0].reason;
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

        const customerId = firstContactId(payload);
        if (!customerId) {
            return failure('Please add the ServiceTitan customer this appointment is for.');
        }
        const startIso = toUtcIso(payload?.startTimeUtc ?? payload?.startTime);
        const durationMinutes = Number(payload?.durationMinutes) > 0 ? Number(payload.durationMinutes) : 60;
        if (!startIso) {
            return failure('Please choose a start time for the appointment.');
        }

        const { auth, stAppKey } = await getContext(helpers, user);
        const tenantId = await helpers.resolveTenantForCustomer({ user, customerId, auth, stAppKey, contactInfo: { id: customerId }, operation: 'createAppointment' });
        const job = await findOpenJob({ helpers, tenantId, customerId, auth, stAppKey });
        if (!job) {
            return failure('This customer has no open job in ServiceTitan. Create the job in ServiceTitan first, then add the appointment.');
        }

        const start = moment.utc(startIso);
        const end = start.clone().add(durationMinutes, 'minutes');
        const specialInstructions = [payload?.title, payload?.summary ?? payload?.description].filter(Boolean).join('\n') || undefined;
        const res = await appointmentApiClient.post(`${getJpmBaseUrl(helpers, tenantId)}/${tenantId}/appointments`, {
            jobId: job.id,
            start: start.toISOString(),
            end: end.toISOString(),
            arrivalWindowStart: start.toISOString(),
            arrivalWindowEnd: end.toISOString(),
            ...(specialInstructions && { specialInstructions })
        }, { headers: headers(auth, stAppKey), _operation: 'createAppointment' });

        const created = res.data?.id ? res.data : null;
        const appointment = created
            ? mapAppointment({ appointment: created, tenantId, customerName: (await fetchCustomerNames({ helpers, tenantId, auth, stAppKey, customerIds: [created.customerId || customerId] })).get(String(created.customerId || customerId)) })
            : null;
        apiLog.logSuccess('ServiceTitan', 'createAppointment', { appointmentId: created?.id, jobId: job.id });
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
            const shift = (value) => (value ? moment.utc(value).add(shiftMs, 'ms').toISOString() : start.toISOString());
            const changed = start.valueOf() !== oldStart.valueOf() || end.valueOf() !== oldEnd.valueOf();
            if (changed) {
                await appointmentApiClient.patch(`${base}/reschedule`, {
                    start: start.toISOString(),
                    end: end.toISOString(),
                    arrivalWindowStart: shift(current.arrivalWindowStart),
                    arrivalWindowEnd: current.arrivalWindowEnd ? shift(current.arrivalWindowEnd) : end.toISOString()
                }, { headers: headers(auth, stAppKey), _operation: 'updateAppointment' });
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
