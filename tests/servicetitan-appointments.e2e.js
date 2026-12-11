#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

// End-to-end test for the ServiceTitan Appointment feature (gate6 test connectors).
//
//   node tests/servicetitan-appointments.e2e.js
//
// It drives the LOCAL App Connect server exactly the way the browser extension does
// (core routes GET/POST /appointments, PATCH /appointments/:id,
// POST /appointments/:id/confirm, POST /appointments/:id/cancel) and then verifies the
// result straight against the ServiceTitan INTEGRATION sandbox (tenant 985994799).
//
// Credentials
//   Everything is read from .env / the environment (and, for the ServiceTitan client
//   credentials, from the connector's own user row in DATABASE_URL -- the same place the
//   server reads them from). No secret is ever printed, logged or written to a file:
//   every value passed to `secret()` is replaced with *** in all output.
//
// Safety
//   The script refuses to run against anything but tenant 985994799 on
//   *-integration.servicetitan.io, and it only ever deletes appointments it created
//   itself (tracked in `createdAppointments`).

const fs = require('fs');
const os = require('os');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const axios = require('axios');
const { sign } = require('jsonwebtoken');
const { Sequelize } = require('sequelize');

// ---------------------------------------------------------------------------
// Fixed sandbox facts (integration tenant only)
// ---------------------------------------------------------------------------
const TENANT_ID = process.env.ST_TEST_TENANT_ID || '985994799';
const ST_API_HOST = 'https://api-integration.servicetitan.io';
const ST_AUTH_URL = 'https://auth-integration.servicetitan.io/connect/token';
const JPM = `${ST_API_HOST}/jpm/v2/tenant/${TENANT_ID}`;
const CRM = `${ST_API_HOST}/crm/v2/tenant/${TENANT_ID}`;

const OPEN_JOB_STATUSES = ['Scheduled', 'Dispatched', 'InProgress', 'Hold'];

const CUSTOMERS = {
    // The customer whose open job gets the create tests; override with ST_TEST_CUSTOMER_ID / _NAME.
    gate6Qa: { id: process.env.ST_TEST_CUSTOMER_ID || '2646279', name: process.env.ST_TEST_CUSTOMER_NAME || 'Gate6 QA' },
    bobGate6: { id: '2570753', name: 'Bob Gate6' },
    bobBob: { id: '2638465', name: 'Bob Bob' },
    // Fallbacks used by T4b/T5b when the Bob customers turn out to have an open job:
    // real sandbox customers with no open job (ST Test2 has Canceled jobs only,
    // Hashashi has none at all).
    noOpenJobA: { id: '2685577', name: 'ST Test2' },
    noOpenJobB: { id: '2685570', name: 'Hashashi' }
};

// That customer's open job (default: Gate6 QA's 8068353); override with ST_TEST_JOB_ID.
const REQUIRED_OPEN_JOB_ID = Number(process.env.ST_TEST_JOB_ID || 8068353);

const MSG = {
    singleNoOpenJob: 'This customer has no open job in ServiceTitan. Create the job in ServiceTitan first, then add the appointment.',
    manyNoOpenJob: 'None of these customers has an open job in ServiceTitan. Create the job in ServiceTitan first, then add the appointment.',
    noParticipant: 'Please add the ServiceTitan customer this appointment is for.'
};

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------
const SECRETS = new Set();

function secret(value) {
    if (typeof value === 'string' && value.length >= 8) SECRETS.add(value);
    return value;
}

function redact(value) {
    let text;
    if (typeof value === 'string') text = value;
    else {
        try { text = JSON.stringify(value); } catch (e) { text = String(value); }
    }
    if (text === undefined) return text;
    for (const s of SECRETS) text = text.split(s).join('***');
    return text
        .replace(/(jwtToken=)[^&\s"']+/gi, '$1***')
        .replace(/(Bearer\s+)[\w.\-]+/gi, '$1***')
        .replace(/("(?:access_token|accessToken|client_secret|st_app_key)"\s*:\s*")[^"]+/gi, '$1***');
}

function show(value, max = 900) {
    const text = redact(value);
    if (text === undefined) return '(no body)';
    return text.length > max ? `${text.slice(0, max)}...` : text;
}

// ---------------------------------------------------------------------------
// Result collection
// ---------------------------------------------------------------------------
const results = [];
const calls = [];          // every local-server call, for the failure evidence
const createdAppointments = [];  // only what THIS run created: { localId, stId, jobId, label }
const notes = [];

function record({ id, action, expected, actual, pass, evidence }) {
    results.push({ id, action, expected, actual, pass: !!pass, evidence: evidence || null });
    const mark = pass ? 'PASS' : 'FAIL';
    console.log(`\n[${mark}] ${id} ${action}`);
    console.log(`       expected: ${expected}`);
    console.log(`       actual:   ${actual}`);
}

function note(text) {
    notes.push(text);
    console.log(`  note: ${text}`);
}

// ---------------------------------------------------------------------------
// Local server client (what the extension calls)
// ---------------------------------------------------------------------------
let BASE_URL;
let JWT;

async function local(method, urlPath, { params, data, testId } = {}) {
    const url = `${BASE_URL}${urlPath}`;
    const started = Date.now();
    const res = await axios.request({
        method,
        url,
        params,
        data,
        headers: {
            Authorization: `Bearer ${JWT}`,       // masked in every printout
            'Content-Type': 'application/json'
        },
        validateStatus: () => true,
        timeout: 60000
    });
    const entry = {
        testId: testId || null,
        method: method.toUpperCase(),
        url: redact(url),
        params: params ? redact(params) : null,
        requestBody: data ? redact(data) : null,
        status: res.status,
        responseBody: show(res.data, 1500)
    };
    calls.push(entry);
    console.log(`  -> ${entry.method} ${entry.url}${params ? `?${new URLSearchParams(params)}` : ''} [${res.status}] (${Date.now() - started}ms)`);
    return res;
}

// ---------------------------------------------------------------------------
// ServiceTitan verification client (read-only except cleanup)
// ---------------------------------------------------------------------------
let stHeaders;

async function stGet(url, params) {
    const res = await axios.get(url, { headers: stHeaders, params, validateStatus: () => true });
    return res;
}

async function stAppointment(appointmentId) {
    const res = await stGet(`${JPM}/appointments/${appointmentId}`);
    return res.status === 200 ? res.data : { __httpStatus: res.status, __body: show(res.data, 300) };
}

async function stOpenJobs(customerId) {
    const res = await stGet(`${JPM}/jobs`, { customerId, pageSize: 100 });
    if (res.status !== 200) return { error: res.status, jobs: [] };
    const jobs = (res.data?.data || [])
        .filter(j => OPEN_JOB_STATUSES.includes(j.jobStatus))
        .sort((a, b) => new Date(b.modifiedOn) - new Date(a.modifiedOn));
    return { error: null, jobs };
}

// The plan names customers, not ids: resolve the id through the CRM API instead of trusting
// a constant. Returns every active customer whose name matches exactly.
async function findCustomersByName(name) {
    const res = await stGet(`${CRM}/customers`, { name, pageSize: 50 });
    if (res.status !== 200) return { error: res.status, matches: [] };
    const wanted = String(name).trim().toLowerCase();
    const matches = (res.data?.data || [])
        .filter(c => String(c.name || '').trim().toLowerCase() === wanted)
        .map(c => ({ id: String(c.id), name: c.name, active: c.active }));
    return { error: null, matches };
}

// Used when the planned "no open job" customers turn out to have one: walk the customer list
// and return the first `count` customers that really have no open job right now.
async function findCustomersWithoutOpenJob(count, excludeIds = []) {
    const found = [];
    for (let page = 1; page <= 4 && found.length < count; page++) {
        const res = await stGet(`${CRM}/customers`, { page, pageSize: 25 });
        if (res.status !== 200) break;
        for (const customer of (res.data?.data || [])) {
            if (found.length >= count) break;
            const id = String(customer.id);
            if (excludeIds.includes(id) || found.some(f => f.id === id)) continue;
            const { error, jobs } = await stOpenJobs(id);
            if (error === null && jobs.length === 0) found.push({ id, name: customer.name });
        }
        if (!res.data?.hasMore) break;
    }
    return found;
}

// The job the connector's documented rule should pick: first participant (in order) with
// an open job, most recently modified job first.
async function expectedJobByRule(customerIds) {
    for (const id of customerIds) {
        const { jobs } = await stOpenJobs(id);
        if (jobs.length > 0) return { customerId: id, job: jobs[0] };
    }
    return { customerId: null, job: null };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function iso(d) { return new Date(d).toISOString().replace(/\.\d{3}Z$/, '.000Z'); }

function sameInstant(a, b) {
    if (!a || !b) return false;
    return new Date(a).getTime() === new Date(b).getTime();
}

function dateOnly(d) { return new Date(d).toISOString().slice(0, 10); }

function contactRef(customer) {
    return { id: customer.id, type: 'Customer', name: customer.name };
}

function createPayload({ title, summary, startIso, durationMinutes, customers }) {
    const payload = { title, summary, startTimeUtc: startIso, durationMinutes };
    if (customers) payload.contacts = customers.map(contactRef);
    return { payload };
}

function connectorMessage(body) {
    return body?.returnMessage?.message ?? '';
}

// local appointment ids are "<tenantId>_<appointmentId>"
function stIdOf(localId) {
    const m = String(localId || '').match(/^(\d+)_(\d+)$/);
    return m ? m[2] : String(localId || '');
}

// When POST /appointments is broken server-side, the edit / reschedule / confirm / cancel
// routes would otherwise be untestable. This creates the appointment straight in the
// sandbox (on the same open job, with the payload ServiceTitan accepts) so those routes
// still get exercised. It is tracked for cleanup like anything else this run creates.
async function createStandIn({ label, startIso, durationMinutes, jobId = REQUIRED_OPEN_JOB_ID }) {
    const end = iso(new Date(new Date(startIso).getTime() + durationMinutes * 60000));
    const res = await axios.post(`${JPM}/appointments`, {
        jobId,
        start: startIso,
        end,
        specialInstructions: `${label} (stand-in created by the e2e script because POST /appointments is broken)`
    }, { headers: stHeaders, validateStatus: () => true });
    if (res.status >= 300 || !res.data?.id) {
        note(`could not create the ${label} stand-in appointment directly in ServiceTitan: HTTP ${res.status} ${show(res.data, 200)}`);
        return null;
    }
    const entry = {
        localId: `${TENANT_ID}_${res.data.id}`,
        stId: String(res.data.id),
        jobId,
        label: `${label} (stand-in)`,
        standIn: true
    };
    createdAppointments.push(entry);
    note(`${label}: created stand-in appointment ${entry.stId} directly in ServiceTitan on job ${jobId} so the remaining routes can be tested.`);
    return entry;
}

async function createViaServer({ testId, title, summary, startIso, durationMinutes, customers, label }) {
    const body = createPayload({ title, summary, startIso, durationMinutes, customers });
    const res = await local('post', '/appointments', { data: body, testId });
    if (res.status === 200 && res.data?.successful && res.data?.appointmentId) {
        const stId = stIdOf(res.data.appointmentId);
        const record = await stAppointment(stId);
        createdAppointments.push({
            localId: res.data.appointmentId,
            stId,
            jobId: record?.jobId ?? null,
            label: label || testId
        });
        return { res, stId, record };
    }
    return { res, stId: null, record: null };
}

// ---------------------------------------------------------------------------
// Bootstrap: connector user, JWT, ServiceTitan token
// ---------------------------------------------------------------------------
async function bootstrap() {
    const port = process.env.PORT || '6066';
    const host = process.env.APP_HOST || 'localhost';
    BASE_URL = process.env.APP_CONNECT_BASE_URL || `http://${host}:${port}`;

    if (!process.env.APP_SERVER_SECRET_KEY) throw new Error('APP_SERVER_SECRET_KEY missing from .env');
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL missing from .env');
    secret(process.env.APP_SERVER_SECRET_KEY);

    const sequelize = new Sequelize(process.env.DATABASE_URL, {
        logging: false,
        dialectOptions: { ssl: { require: true, rejectUnauthorized: false } }
    });

    // The connector user the extension is signed in as. Only the gate6.* ServiceTitan
    // connectors expose appointments (see src/index.ts).
    const wanted = process.env.ST_TEST_USER_ID;
    const [rows] = await sequelize.query(
        wanted
            ? `select id, platform, "platformAdditionalInfo" as pai from users where id = '${wanted.replace(/'/g, "''")}'`
            : `select id, platform, "platformAdditionalInfo" as pai from users
               where platform in ('gate6.servicetitan', 'gate6.servicetitan1')
                 and "platformAdditionalInfo"->>'tenant' = '${TENANT_ID}'
                 and "accessToken" is not null
               order by id limit 1`
    );
    await sequelize.close();

    if (!rows.length) throw new Error('No appointment-enabled ServiceTitan user found in the database.');
    const user = rows[0];
    const pai = typeof user.pai === 'string' ? JSON.parse(user.pai) : user.pai;

    // --- hard safety gate: integration sandbox only -------------------------
    if (String(pai.tenant) !== TENANT_ID) {
        throw new Error(`Refusing to run: user tenant ${pai.tenant} is not the integration tenant ${TENANT_ID}.`);
    }
    for (const url of [ST_API_HOST, ST_AUTH_URL, process.env.SERVICE_TITAN_CRM_URI, process.env.SERVICE_TITAN_JPM_URI]) {
        if (url && !/-integration\.servicetitan\.io/.test(url)) {
            throw new Error(`Refusing to run: ${url} is not a ServiceTitan integration host.`);
        }
    }

    secret(pai.client_id);
    secret(pai.client_secret);
    secret(pai.st_app_key);

    JWT = secret(sign({ id: user.id, platform: user.platform }, process.env.APP_SERVER_SECRET_KEY, { expiresIn: '2w' }));

    const tokenRes = await axios.post(
        ST_AUTH_URL,
        new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: pai.client_id,
            client_secret: pai.client_secret
        }).toString(),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
    secret(tokenRes.data.access_token);
    stHeaders = {
        Authorization: `Bearer ${tokenRes.data.access_token}`,
        'ST-App-Key': pai.st_app_key,
        'Content-Type': 'application/json'
    };

    console.log('ServiceTitan appointments e2e');
    console.log(`  server:    ${BASE_URL}`);
    console.log(`  connector: ${user.platform}  user: ${user.id}`);
    console.log(`  tenant:    ${TENANT_ID} (integration sandbox)`);
    console.log('  jwt / tokens / app key: *** (never printed)');
    return user;
}

// ---------------------------------------------------------------------------
// Preflight
// ---------------------------------------------------------------------------
async function preflight() {
    const alive = await axios.get(`${BASE_URL}/serverVersionInfo`, { validateStatus: () => true, timeout: 10000 })
        .catch(e => ({ status: 0, data: e.message }));
    if (alive.status !== 200) throw new Error(`Local server not reachable at ${BASE_URL} (status ${alive.status}).`);

    const job = await stGet(`${JPM}/jobs/${REQUIRED_OPEN_JOB_ID}`);
    if (job.status !== 200) {
        throw new Error(`STOP: job #${REQUIRED_OPEN_JOB_ID} could not be read (HTTP ${job.status}).`);
    }
    if (!OPEN_JOB_STATUSES.includes(job.data.jobStatus)) {
        throw new Error(`STOP: job #${REQUIRED_OPEN_JOB_ID} is ${job.data.jobStatus}, not open. Re-open it or create a new open job for Gate6 QA before testing.`);
    }
    console.log(`  job #${REQUIRED_OPEN_JOB_ID}: ${job.data.jobStatus} (customer ${job.data.customerId}) - open, OK`);

    // A job given on the command line: its own customer gets the create tests.
    if (process.env.ST_TEST_JOB_ID) {
        CUSTOMERS.gate6Qa.id = String(job.data.customerId);
        const customer = await stGet(`${CRM}/customers/${job.data.customerId}`);
        if (customer.status === 200 && customer.data?.name) CUSTOMERS.gate6Qa.name = customer.data.name;
        console.log(`  test customer (from job #${REQUIRED_OPEN_JOB_ID}): "${CUSTOMERS.gate6Qa.name}" -> ${CUSTOMERS.gate6Qa.id}`);
    }

    // The plan gives names for Bob Gate6 / Bob Bob: look the ids up through the API.
    for (const key of (process.env.ST_TEST_JOB_ID ? ['bobGate6', 'bobBob'] : ['gate6Qa', 'bobGate6', 'bobBob'])) {
        const planned = CUSTOMERS[key];
        const { error, matches } = await findCustomersByName(planned.name);
        if (error) {
            note(`could not look "${planned.name}" up in the CRM API (HTTP ${error}); using the planned id ${planned.id}.`);
            continue;
        }
        if (!matches.length) {
            note(`CRM API returned no customer named "${planned.name}"; using the planned id ${planned.id}.`);
            continue;
        }
        if (!matches.some(m => m.id === planned.id)) {
            note(`"${planned.name}" resolves to ${matches.map(m => m.id).join(', ')} in the CRM API, not ${planned.id}; using ${matches[0].id}.`);
            planned.id = matches[0].id;
        }
        else if (matches.length > 1) {
            note(`"${planned.name}" matches several customers (${matches.map(m => m.id).join(', ')}); using the planned id ${planned.id}.`);
        }
        console.log(`  customer "${planned.name}" -> ${planned.id} (looked up through the CRM API)`);
    }

    // The plan assumes Bob Gate6 / Bob Bob have no open job. Verify, don't assume.
    const drift = [];
    for (const key of ['bobGate6', 'bobBob']) {
        const { jobs } = await stOpenJobs(CUSTOMERS[key].id);
        if (jobs.length > 0) {
            drift.push(`${CUSTOMERS[key].name} (${CUSTOMERS[key].id}) has open job(s) ${jobs.map(j => `${j.id}:${j.jobStatus}`).join(', ')}`);
        }
    }
    if (drift.length) {
        note(`TEST DATA DRIFT - ${drift.join('; ')}. T3/T4/T5 expectations in the plan assume these customers have no open job; T4b/T5b re-test the rule with customers that really have none.`);
    }
    return drift;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
const t2 = { startIso: null, endIso: null, localId: null, stId: null };

async function T1_list() {
    const today = new Date();
    const upcoming = {
        startDate: dateOnly(today),
        endDate: dateOnly(new Date(today.getTime() + 30 * 864e5))
    };
    const past = {
        startDate: dateOnly(new Date(today.getTime() - 60 * 864e5)),
        endDate: dateOnly(new Date(today.getTime() - 1 * 864e5))
    };

    const up = await local('get', '/appointments', { params: upcoming, testId: 'T1' });
    const okUp = up.status === 200 && up.data?.successful === true && Array.isArray(up.data?.appointments);
    record({
        id: 'T1a',
        action: `GET /appointments (upcoming ${upcoming.startDate}..${upcoming.endDate})`,
        expected: 'HTTP 200, successful=true, appointments array',
        actual: okUp
            ? `HTTP 200, successful=true, ${up.data.appointments.length} appointment(s)`
            : `HTTP ${up.status}, body ${show(up.data, 300)}`,
        pass: okUp,
        evidence: okUp ? null : show(up.data, 800)
    });

    const pa = await local('get', '/appointments', { params: past, testId: 'T1' });
    const okPast = pa.status === 200 && pa.data?.successful === true && Array.isArray(pa.data?.appointments);
    // Does the connector honour the requested window at all?
    const windowStart = new Date(`${past.startDate}T00:00:00Z`).getTime();
    const windowEnd = new Date(`${past.endDate}T23:59:59Z`).getTime();
    const outside = okPast
        ? pa.data.appointments.filter(a => {
            const t = new Date(a.startTimeUtc).getTime();
            return Number.isFinite(t) && (t < windowStart || t > windowEnd);
        })
        : [];
    record({
        id: 'T1b',
        action: `GET /appointments (past ${past.startDate}..${past.endDate})`,
        expected: 'HTTP 200, successful=true, appointments array, all starts inside the requested window',
        actual: !okPast
            ? `HTTP ${pa.status}, body ${show(pa.data, 300)}`
            : `HTTP 200, successful=true, ${pa.data.appointments.length} appointment(s); ${outside.length} start outside the requested window`
                + (outside.length ? ` (e.g. ${outside[0].startTimeUtc})` : ''),
        pass: okPast && outside.length === 0,
        evidence: okPast && outside.length
            ? `requested ${past.startDate}..${past.endDate}; returned starts include ${outside.slice(0, 3).map(a => a.startTimeUtc).join(', ')}`
            : null
    });

    if (!okUp) {
        // Pin the cause: run the same ServiceTitan list call with and without the
        // connector's sort parameter.
        const withSort = await stGet(`${JPM}/appointments`, { pageSize: 2, sort: '+start' });
        const withoutSort = await stGet(`${JPM}/appointments`, { pageSize: 2 });
        record({
            id: 'T1d',
            action: "Cause probe: ServiceTitan GET /appointments with and without sort='+start'",
            expected: 'isolate which parameter ServiceTitan rejects',
            actual: `sort='+start': HTTP ${withSort.status} ${show(withSort.data?.errors || withSort.data, 160)} | no sort: HTTP ${withoutSort.status}`,
            pass: withSort.status === 400 && withoutSort.status === 200,
            evidence: "ServiceTitan's JPM v2 appointments endpoint does not accept the sort values the connector sends."
        });
    }

    if (okUp) {
        const sample = up.data.appointments[0];
        if (sample) {
            const fields = ['id', 'title', 'startTimeUtc', 'durationMinutes', 'status'];
            const missing = fields.filter(f => sample[f] === undefined);
            record({
                id: 'T1c',
                action: 'List item shape',
                expected: 'each appointment carries id, title, startTimeUtc, durationMinutes, status',
                actual: missing.length ? `missing: ${missing.join(', ')}` : `all present (sample id ${sample.id}, status ${sample.status})`,
                pass: missing.length === 0
            });
        }
    }
    return up.data?.appointments || [];
}

async function T2_create() {
    const base = new Date();
    base.setUTCDate(base.getUTCDate() + 3);
    base.setUTCHours(15, 0, 0, 0);          // 3:00 PM UTC, 3 days out
    t2.startIso = iso(base);
    t2.endIso = iso(new Date(base.getTime() + 60 * 60000));

    const { res, stId, record: stRec } = await createViaServer({
        testId: 'T2',
        title: 'AUTO-TEST T2',
        summary: 'automation',
        startIso: t2.startIso,
        durationMinutes: 60,
        customers: [CUSTOMERS.gate6Qa],
        label: 'T2 Gate6 QA'
    });

    if (!(res.status === 200 && res.data?.successful)) {
        record({
            id: 'T2',
            action: 'POST /appointments [Gate6 QA] start+3d 15:00Z, 60min',
            expected: `created on job ${REQUIRED_OPEN_JOB_ID}, start ${t2.startIso}, end ${t2.endIso}`,
            actual: `HTTP ${res.status} ${show(res.data, 400)}`,
            pass: false,
            evidence: show(res.data, 1200)
        });
        // Prove what ServiceTitan does accept, so the cause is unambiguous.
        const withWindow = await axios.post(`${JPM}/appointments`, {
            jobId: REQUIRED_OPEN_JOB_ID, start: t2.startIso, end: t2.endIso,
            arrivalWindowStart: t2.startIso, arrivalWindowEnd: t2.endIso
        }, { headers: stHeaders, validateStatus: () => true });
        if (withWindow.status < 300 && withWindow.data?.id) {
            createdAppointments.push({ localId: `${TENANT_ID}_${withWindow.data.id}`, stId: String(withWindow.data.id), jobId: REQUIRED_OPEN_JOB_ID, label: 'T2c probe' });
        }
        const withoutWindow = await axios.post(`${JPM}/appointments`, {
            jobId: REQUIRED_OPEN_JOB_ID, start: t2.startIso, end: t2.endIso
        }, { headers: stHeaders, validateStatus: () => true });
        if (withoutWindow.status < 300 && withoutWindow.data?.id) {
            createdAppointments.push({ localId: `${TENANT_ID}_${withoutWindow.data.id}`, stId: String(withoutWindow.data.id), jobId: REQUIRED_OPEN_JOB_ID, label: 'T2c probe' });
        }
        record({
            id: 'T2c',
            action: 'Cause probe: same POST straight to ServiceTitan, with and without arrivalWindowStart/End',
            expected: 'isolate which field ServiceTitan rejects',
            actual: `with arrival window: HTTP ${withWindow.status} ${show(withWindow.data?.title || withWindow.data, 160)} | without arrival window: HTTP ${withoutWindow.status}`,
            pass: withWindow.status === 400 && withoutWindow.status < 300,
            evidence: 'The connector always sends arrivalWindowStart/arrivalWindowEnd on create; ServiceTitan rejects any arrival window on POST /appointments.'
        });
        // Keep going: create a stand-in so T7-T10 still test the other routes.
        const standIn = await createStandIn({ label: 'T2', startIso: t2.startIso, durationMinutes: 60 });
        if (standIn) { t2.localId = standIn.localId; t2.stId = standIn.stId; t2.viaStandIn = true; }
        return;
    }
    t2.localId = res.data.appointmentId;
    t2.stId = stId;

    const onRightJob = String(stRec?.jobId) === String(REQUIRED_OPEN_JOB_ID);
    const startOk = sameInstant(stRec?.start, t2.startIso);
    const endOk = sameInstant(stRec?.end, t2.endIso);
    record({
        id: 'T2',
        action: 'POST /appointments [Gate6 QA] start+3d 15:00Z, 60min, title "AUTO-TEST T2", notes "automation"',
        expected: `success; ServiceTitan appointment on job ${REQUIRED_OPEN_JOB_ID} with start ${t2.startIso} and end ${t2.endIso}`,
        actual: `success, appointment ${t2.localId}; ServiceTitan: job ${stRec?.jobId}, start ${stRec?.start}, end ${stRec?.end}, specialInstructions ${JSON.stringify(stRec?.specialInstructions)}`,
        pass: onRightJob && startOk && endOk,
        evidence: onRightJob && startOk && endOk ? null : `ST record: ${show(stRec, 600)}`
    });

    record({
        id: 'T2b',
        action: 'Title + notes land in ServiceTitan',
        expected: 'specialInstructions contains "AUTO-TEST T2" and "automation" (ServiceTitan appointments have no title field)',
        actual: `specialInstructions = ${JSON.stringify(stRec?.specialInstructions)}`,
        pass: typeof stRec?.specialInstructions === 'string'
            && stRec.specialInstructions.includes('AUTO-TEST T2')
            && stRec.specialInstructions.includes('automation')
    });
}

async function T3_createTwoParticipants() {
    const order = [CUSTOMERS.bobGate6, CUSTOMERS.gate6Qa];
    const rule = await expectedJobByRule(order.map(c => c.id));

    const start = new Date();
    start.setUTCDate(start.getUTCDate() + 4);
    start.setUTCHours(15, 0, 0, 0);

    const { res, stId, record: stRec } = await createViaServer({
        testId: 'T3',
        title: 'AUTO-TEST T3',
        summary: 'automation',
        startIso: iso(start),
        durationMinutes: 60,
        customers: order,
        label: 'T3 [Bob Gate6, Gate6 QA]'
    });

    const ok = res.status === 200 && res.data?.successful === true;
    const landedJob = stRec?.jobId;
    const ruleOk = ok && rule.job && String(landedJob) === String(rule.job.id);
    record({
        id: 'T3',
        action: 'POST /appointments [Bob Gate6, Gate6 QA]',
        expected: `success on job ${REQUIRED_OPEN_JOB_ID} (plan); by the first-participant-with-an-open-job rule: job ${rule.job ? rule.job.id : 'none'} (customer ${rule.customerId || 'none'})`,
        actual: ok
            ? `success, appointment ${res.data.appointmentId} on job ${landedJob} (customer ${stRec?.customerId})`
            : `HTTP ${res.status} ${show(res.data, 300)}`,
        pass: ok && String(landedJob) === String(REQUIRED_OPEN_JOB_ID),
        evidence: ok && String(landedJob) !== String(REQUIRED_OPEN_JOB_ID)
            ? `Rule check: ${ruleOk ? 'the connector followed the documented rule' : 'the connector did NOT follow the documented rule'}; first participant Bob Gate6 (${CUSTOMERS.bobGate6.id}) currently has open job(s), so the appointment did not go to ${REQUIRED_OPEN_JOB_ID}.`
            : null
    });
    if (ok) {
        record({
            id: 'T3b',
            action: 'Participant order rule',
            expected: `appointment on the first participant with an open job (job ${rule.job ? rule.job.id : 'none'})`,
            actual: `appointment on job ${landedJob}`,
            pass: !!ruleOk
        });
        return { localId: res.data.appointmentId, stId };
    }
    // Stand-in so T10 can still cancel a second appointment through the server.
    const start2 = new Date();
    start2.setUTCDate(start2.getUTCDate() + 4);
    start2.setUTCHours(15, 0, 0, 0);
    const standIn = await createStandIn({ label: 'T3', startIso: iso(start2), durationMinutes: 60 });
    return standIn ? { localId: standIn.localId, stId: standIn.stId, viaStandIn: true } : null;
}

async function T4_singleNoOpenJob() {
    const start = new Date();
    start.setUTCDate(start.getUTCDate() + 5);
    start.setUTCHours(15, 0, 0, 0);

    const { res } = await createViaServer({
        testId: 'T4',
        title: 'AUTO-TEST T4',
        summary: 'automation',
        startIso: iso(start),
        durationMinutes: 60,
        customers: [CUSTOMERS.bobGate6],
        label: 'T4 [Bob Gate6]'
    });
    const message = connectorMessage(res.data);
    record({
        id: 'T4',
        action: 'POST /appointments [Bob Gate6]',
        expected: `successful=false with "${MSG.singleNoOpenJob}"`,
        actual: res.data?.successful
            ? `successful=true - appointment ${res.data.appointmentId} was created (Bob Gate6 has an open job in the sandbox)`
            : `successful=false, message "${message}"`,
        pass: res.status === 200 && res.data?.successful === false && message === MSG.singleNoOpenJob,
        evidence: show(res.data, 600)
    });
}

// Substitutes for T4b/T5b: customers that really have no open job at this moment. The planned
// ones are preferred; anything missing is found through the API instead of assumed.
let substitutes = null;
async function resolveSubstitutes() {
    if (substitutes) return substitutes;
    const usable = [];
    for (const candidate of [CUSTOMERS.noOpenJobA, CUSTOMERS.noOpenJobB]) {
        const { error, jobs } = await stOpenJobs(candidate.id);
        if (error === null && jobs.length === 0) usable.push(candidate);
        else note(`planned substitute ${candidate.name} (${candidate.id}) is unusable: ${error ? `jobs lookup HTTP ${error}` : `now has open job(s) ${jobs.map(j => j.id).join(', ')}`}`);
    }
    if (usable.length < 2) {
        const exclude = [...usable.map(c => c.id), CUSTOMERS.gate6Qa.id, CUSTOMERS.bobGate6.id, CUSTOMERS.bobBob.id];
        const extra = await findCustomersWithoutOpenJob(2 - usable.length, exclude);
        if (extra.length) note(`substitutes found through the CRM API: ${extra.map(c => `${c.name} (${c.id})`).join(', ')}`);
        usable.push(...extra);
    }
    substitutes = usable;
    return substitutes;
}

async function T4b_singleNoOpenJobReal() {
    const picked = (await resolveSubstitutes())[0];
    if (!picked) {
        record({
            id: 'T4b',
            action: 'POST /appointments [substitute customer with no open job]',
            expected: MSG.singleNoOpenJob,
            actual: 'skipped - no customer without an open job could be found in the sandbox',
            pass: false
        });
        return;
    }
    CUSTOMERS.noOpenJobA = picked;
    const start = new Date();
    start.setUTCDate(start.getUTCDate() + 5);
    start.setUTCHours(16, 0, 0, 0);
    const { res } = await createViaServer({
        testId: 'T4b',
        title: 'AUTO-TEST T4b',
        summary: 'automation',
        startIso: iso(start),
        durationMinutes: 60,
        customers: [CUSTOMERS.noOpenJobA],
        label: `T4b [${CUSTOMERS.noOpenJobA.name}]`
    });
    const message = connectorMessage(res.data);
    record({
        id: 'T4b',
        action: `POST /appointments [${CUSTOMERS.noOpenJobA.name} ${CUSTOMERS.noOpenJobA.id}] - a customer whose jobs are all Canceled`,
        expected: `successful=false with "${MSG.singleNoOpenJob}"`,
        actual: res.data?.successful
            ? `successful=true - appointment ${res.data.appointmentId} created`
            : `successful=false, message "${message}"`,
        pass: res.status === 200 && res.data?.successful === false && message === MSG.singleNoOpenJob,
        evidence: show(res.data, 600)
    });
}

async function T5_manyNoOpenJob() {
    const start = new Date();
    start.setUTCDate(start.getUTCDate() + 6);
    start.setUTCHours(15, 0, 0, 0);
    const { res } = await createViaServer({
        testId: 'T5',
        title: 'AUTO-TEST T5',
        summary: 'automation',
        startIso: iso(start),
        durationMinutes: 60,
        customers: [CUSTOMERS.bobBob, CUSTOMERS.bobGate6],
        label: 'T5 [Bob Bob, Bob Gate6]'
    });
    const message = connectorMessage(res.data);
    record({
        id: 'T5',
        action: 'POST /appointments [Bob Bob, Bob Gate6]',
        expected: `successful=false with "${MSG.manyNoOpenJob}"`,
        actual: res.data?.successful
            ? `successful=true - appointment ${res.data.appointmentId} was created (both customers have an open job in the sandbox)`
            : `successful=false, message "${message}"`,
        pass: res.status === 200 && res.data?.successful === false && message === MSG.manyNoOpenJob,
        evidence: show(res.data, 600)
    });
}

async function T5b_manyNoOpenJobReal() {
    const available = await resolveSubstitutes();
    if (available.length < 2) {
        record({
            id: 'T5b',
            action: 'POST /appointments [two substitute customers with no open job]',
            expected: MSG.manyNoOpenJob,
            actual: `skipped - only ${available.length} customer(s) without an open job could be found`,
            pass: false
        });
        return;
    }
    const pair = [available[1], available[0]];
    const start = new Date();
    start.setUTCDate(start.getUTCDate() + 6);
    start.setUTCHours(16, 0, 0, 0);
    const { res } = await createViaServer({
        testId: 'T5b',
        title: 'AUTO-TEST T5b',
        summary: 'automation',
        startIso: iso(start),
        durationMinutes: 60,
        customers: pair,
        label: `T5b [${pair.map(p => p.name).join(', ')}]`
    });
    const message = connectorMessage(res.data);
    record({
        id: 'T5b',
        action: `POST /appointments [${pair.map(p => `${p.name} ${p.id}`).join(', ')}] - two customers with no open job`,
        expected: `successful=false with "${MSG.manyNoOpenJob}"`,
        actual: res.data?.successful
            ? `successful=true - appointment ${res.data.appointmentId} created`
            : `successful=false, message "${message}"`,
        pass: res.status === 200 && res.data?.successful === false && message === MSG.manyNoOpenJob,
        evidence: show(res.data, 600)
    });
}

async function T6_noParticipant() {
    const start = new Date();
    start.setUTCDate(start.getUTCDate() + 7);
    start.setUTCHours(15, 0, 0, 0);

    // (a) contacts omitted entirely
    const resA = await local('post', '/appointments', {
        testId: 'T6',
        data: { payload: { title: 'AUTO-TEST T6', summary: 'automation', startTimeUtc: iso(start), durationMinutes: 60 } }
    });
    const msgA = connectorMessage(resA.data);
    record({
        id: 'T6a',
        action: 'POST /appointments with no contacts field',
        expected: `successful=false with a message asking for the ServiceTitan customer ("${MSG.noParticipant}")`,
        actual: resA.status === 200
            ? (resA.data?.successful ? `successful=true - appointment ${resA.data.appointmentId} created` : `successful=false, message "${msgA}"`)
            : `HTTP ${resA.status} ${show(resA.data, 300)}`,
        pass: resA.status === 200 && resA.data?.successful === false && msgA === MSG.noParticipant,
        evidence: show(resA.data, 600)
    });
    if (resA.data?.successful && resA.data?.appointmentId) {
        createdAppointments.push({ localId: resA.data.appointmentId, stId: stIdOf(resA.data.appointmentId), jobId: null, label: 'T6a' });
    }

    // (b) empty contacts array (what the picker sends when nothing is matched)
    const resB = await local('post', '/appointments', {
        testId: 'T6',
        data: { payload: { title: 'AUTO-TEST T6', summary: 'automation', startTimeUtc: iso(start), durationMinutes: 60, contacts: [] } }
    });
    const msgB = connectorMessage(resB.data);
    record({
        id: 'T6b',
        action: 'POST /appointments with contacts: []',
        expected: `successful=false with "${MSG.noParticipant}"`,
        actual: resB.status === 200
            ? (resB.data?.successful ? `successful=true - appointment ${resB.data.appointmentId} created` : `successful=false, message "${msgB}"`)
            : `HTTP ${resB.status} ${show(resB.data, 300)}`,
        pass: resB.status === 200 && resB.data?.successful === false && msgB === MSG.noParticipant,
        evidence: show(resB.data, 600)
    });
    if (resB.data?.successful && resB.data?.appointmentId) {
        createdAppointments.push({ localId: resB.data.appointmentId, stId: stIdOf(resB.data.appointmentId), jobId: null, label: 'T6b' });
    }
}

async function T7_edit() {
    if (!t2.localId) {
        record({ id: 'T7', action: 'PATCH /appointments/:id (edit T2)', expected: 'notes updated in ServiceTitan', actual: 'skipped - T2 did not create an appointment', pass: false });
        return;
    }
    const newSummary = 'automation - edited by T7';
    const res = await local('patch', `/appointments/${encodeURIComponent(t2.localId)}`, {
        testId: 'T7',
        data: { patch: { title: 'AUTO-TEST T2 (edited)', summary: newSummary } }
    });
    const stRec = await stAppointment(t2.stId);
    const ok = res.status === 200 && res.data?.successful === true && stRec?.specialInstructions === newSummary;
    record({
        id: 'T7',
        action: `PATCH /appointments/:id {title, summary} on the T2 appointment${t2.viaStandIn ? " (stand-in)" : ""}`,
        expected: `HTTP 200 successful=true; ServiceTitan specialInstructions = "${newSummary}"`,
        actual: res.status === 200
            ? `successful=${res.data?.successful}; ServiceTitan specialInstructions = ${JSON.stringify(stRec?.specialInstructions)}`
            : `HTTP ${res.status} ${show(res.data, 400)}`,
        pass: ok,
        evidence: ok ? null : `response ${show(res.data, 700)} | ST record ${show(stRec, 400)}`
    });
    record({
        id: 'T7b',
        action: 'Title change on an edit',
        expected: 'documented behaviour: ServiceTitan appointments have no title, so the title is not stored; the returned title stays "<customer> - Appointment <number>"',
        actual: `returned title: ${JSON.stringify(res.data?.appointment?.title)}`,
        pass: typeof res.data?.appointment?.title === 'string' && !res.data.appointment.title.includes('edited')
    });
}

async function T8_reschedule() {
    if (!t2.localId) {
        record({ id: 'T8', action: 'PATCH /appointments/:id (reschedule T2)', expected: 'new start/end in ServiceTitan', actual: 'skipped - T2 did not create an appointment', pass: false });
        return;
    }
    const newStart = iso(new Date(new Date(t2.startIso).getTime() + 864e5));
    const newEnd = iso(new Date(new Date(newStart).getTime() + 60 * 60000));
    const res = await local('patch', `/appointments/${encodeURIComponent(t2.localId)}`, {
        testId: 'T8',
        data: { patch: { startTimeUtc: newStart, durationMinutes: 60 } }
    });
    const stRec = await stAppointment(t2.stId);
    const ok = res.status === 200 && res.data?.successful === true
        && sameInstant(stRec?.start, newStart) && sameInstant(stRec?.end, newEnd);
    record({
        id: 'T8',
        action: 'PATCH /appointments/:id {startTimeUtc +1 day, durationMinutes 60}',
        expected: `ServiceTitan start ${newStart}, end ${newEnd}`,
        actual: res.status === 200
            ? `successful=${res.data?.successful}; ServiceTitan start ${stRec?.start}, end ${stRec?.end}`
            : `HTTP ${res.status} ${show(res.data, 400)}`,
        pass: ok,
        evidence: ok ? null : `response ${show(res.data, 700)} | ST record ${show(stRec, 400)}`
    });
    if (ok) { t2.startIso = newStart; t2.endIso = newEnd; }
}

async function T9_confirm() {
    if (!t2.localId) {
        record({ id: 'T9', action: 'POST /appointments/:id/confirm', expected: 'isConfirmed=true in ServiceTitan', actual: 'skipped - T2 did not create an appointment', pass: false });
        return;
    }
    const before = await stAppointment(t2.stId);
    const res = await local('post', `/appointments/${encodeURIComponent(t2.localId)}/confirm`, { testId: 'T9', data: {} });
    const after = await stAppointment(t2.stId);
    const ok = res.status === 200 && res.data?.successful === true && after?.isConfirmed === true;
    record({
        id: 'T9',
        action: 'POST /appointments/:id/confirm',
        expected: 'HTTP 200 successful=true; ServiceTitan isConfirmed flips to true',
        actual: res.status === 200
            ? `successful=${res.data?.successful}; isConfirmed ${before?.isConfirmed} -> ${after?.isConfirmed}, status ${after?.status}`
            : `HTTP ${res.status} ${show(res.data, 400)}`,
        pass: ok,
        evidence: ok ? null : `response ${show(res.data, 900)} | ST isConfirmed before ${before?.isConfirmed} after ${after?.isConfirmed}`
    });
}

async function T10_cancel(t3) {
    const targets = [
        { label: 'T2', localId: t2.localId, stId: t2.stId },
        { label: 'T3', localId: t3?.localId, stId: t3?.stId }
    ].filter(t => t.localId);

    if (!targets.length) {
        record({ id: 'T10', action: 'POST /appointments/:id/cancel', expected: 'appointments canceled', actual: 'skipped - nothing was created', pass: false });
        return;
    }

    for (const target of targets) {
        const res = await local('post', `/appointments/${encodeURIComponent(target.localId)}/cancel`, { testId: 'T10', data: {} });
        const after = await stAppointment(target.stId);
        const goneOrCanceled = after?.__httpStatus === 404
            || String(after?.status || '').toLowerCase().startsWith('cancel')
            || after?.active === false;
        const ok = res.status === 200 && res.data?.successful === true && goneOrCanceled;
        record({
            id: `T10-${target.label}`,
            action: `POST /appointments/${target.localId}/cancel`,
            expected: 'HTTP 200 successful=true; appointment canceled/removed in ServiceTitan',
            actual: res.status === 200
                ? `successful=${res.data?.successful}; ServiceTitan now: ${after?.__httpStatus ? `HTTP ${after.__httpStatus}` : `status ${after.status}, active ${after.active}`}`
                : `HTTP ${res.status} ${show(res.data, 400)}`,
            pass: ok,
            evidence: ok ? null : `response ${show(res.data, 700)} | ST record ${show(after, 400)}`
        });
        if (ok) {
            const tracked = createdAppointments.find(a => a.stId === target.stId);
            if (tracked) tracked.canceled = true;
        }
    }

    // And the list must no longer show them as live appointments.
    const today = new Date();
    const list = await local('get', '/appointments', {
        testId: 'T10',
        params: { startDate: dateOnly(today), endDate: dateOnly(new Date(today.getTime() + 30 * 864e5)) }
    });
    const listOk = list.status === 200 && list.data?.successful === true && Array.isArray(list.data?.appointments);
    const stillThere = listOk
        ? list.data.appointments.filter(a => targets.some(t => String(a.id) === String(t.localId)) && a.status !== 'cancelled')
        : [];
    record({
        id: 'T10-list',
        action: 'GET /appointments after cancelling',
        expected: 'the canceled appointments are gone from the list, or shown with status "cancelled"',
        actual: !listOk
            ? `cannot be checked - the list route itself fails: HTTP ${list.status} ${show(list.data?.returnMessage?.message || list.data, 200)}`
            : (stillThere.length
                ? `${stillThere.length} canceled appointment(s) still listed as ${stillThere.map(a => a.status).join(', ')}`
                : 'not present in the list (ServiceTitan deletes the appointment, so it is never listed as "cancelled")'),
        pass: listOk && stillThere.length === 0
    });
}

// ---------------------------------------------------------------------------
// Cleanup: only appointments created by this run
// ---------------------------------------------------------------------------
async function cleanup() {
    console.log('\n--- cleanup ---');
    for (const appt of createdAppointments) {
        if (appt.canceled) { console.log(`  ${appt.stId} (${appt.label}) already canceled`); continue; }
        const current = await stAppointment(appt.stId);
        if (current?.__httpStatus === 404) { appt.canceled = true; console.log(`  ${appt.stId} (${appt.label}) already gone`); continue; }
        const res = await local('post', `/appointments/${encodeURIComponent(appt.localId)}/cancel`, { testId: 'cleanup', data: {} });
        let after = await stAppointment(appt.stId);
        if (!(after?.__httpStatus === 404 || after?.active === false || String(after?.status || '').toLowerCase().startsWith('cancel'))) {
            // Fall back to a direct delete of the appointment WE created.
            const del = await axios.delete(`${JPM}/appointments/${appt.stId}`, { headers: stHeaders, validateStatus: () => true });
            console.log(`  direct DELETE ${appt.stId} -> HTTP ${del.status}`);
            after = await stAppointment(appt.stId);
        }
        appt.canceled = after?.__httpStatus === 404 || after?.active === false || String(after?.status || '').toLowerCase().startsWith('cancel');
        console.log(`  ${appt.stId} (${appt.label}) cleanup via server HTTP ${res.status} -> ${appt.canceled ? 'removed' : 'STILL PRESENT'}`);
    }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
function summarize() {
    const pass = results.filter(r => r.pass).length;
    console.log('\n================ SUMMARY ================');
    console.log(`${pass}/${results.length} checks passed`);
    for (const r of results) console.log(` ${r.pass ? 'PASS' : 'FAIL'}  ${r.id.padEnd(9)} ${r.action}`);
    console.log('\nAppointments created by this run:');
    for (const a of createdAppointments) {
        console.log(`  local ${a.localId} (ServiceTitan ${a.stId}) on job ${a.jobId} - ${a.label} - ${a.canceled ? 'canceled' : 'NOT canceled'}`);
    }
    if (notes.length) {
        console.log('\nNotes:');
        for (const n of notes) console.log(`  - ${n}`);
    }

    const out = path.join(os.tmpdir(), 'servicetitan-appointments-e2e-results.json');
    fs.writeFileSync(out, JSON.stringify({ results, calls, createdAppointments, notes }, null, 2));
    console.log(`\nMachine-readable results (redacted): ${out}`);
    return pass === results.length;
}

// ---------------------------------------------------------------------------
async function main() {
    await bootstrap();
    await preflight();

    await T1_list();
    await T2_create();
    const t3 = await T3_createTwoParticipants();
    await T4_singleNoOpenJob();
    await T4b_singleNoOpenJobReal();
    await T5_manyNoOpenJob();
    await T5b_manyNoOpenJobReal();
    await T6_noParticipant();
    await T7_edit();
    await T8_reschedule();
    await T9_confirm();
    await T10_cancel(t3);

    await cleanup();
    const allPassed = summarize();
    process.exitCode = allPassed ? 0 : 1;
}

main().catch(async (e) => {
    console.error('\nFATAL:', redact(e.message));
    if (e.response) console.error('  HTTP', e.response.status, show(e.response.data, 500));
    try { await cleanup(); } catch (cleanupError) { console.error('  cleanup failed:', redact(cleanupError.message)); }
    summarize();
    process.exitCode = 1;
});
