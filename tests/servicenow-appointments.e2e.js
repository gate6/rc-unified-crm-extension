#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

// End-to-end test for the ServiceNow Appointment feature (platform gate6.servicenowtest).
//
//   node tests/servicenow-appointments.e2e.js
//
// It drives the LOCAL App Connect server the way the browser extension does
// (GET/POST /appointments, PATCH /appointments/:id, GET /appointments/:id/refresh,
// POST /appointments/:id/confirm, POST /appointments/:id/cancel) and verifies every result
// straight in ServiceNow through the Table API on sn_customerservice_appointment.
//
// Credentials
//   .env (APP_SERVER_SECRET_KEY, DATABASE_URL). The ServiceNow call uses the same access token
//   the connector uses: the user's row in the users table, which the local server refreshes.
//   This script never refreshes or writes a token. No secret is printed: every value passed to
//   secret() is replaced with *** in all output.
//
// Safety
//   Runs only against dev394876.service-now.com. Only cancels appointments it created itself
//   (tracked in `created`). Cancel never deletes: the record stays on the case with State
//   Cancelled, or marked "[Cancelled] " where State is read-only. The script never deletes anything directly. Never changes the test
//   contacts, the cases, contact "QA No Case", case CS0001014 or appointment TACT0001001.
//
// Overrides: APP_CONNECT_BASE_URL (default http://localhost:$PORT), SN_TEST_USER_ID.

const fs = require('fs');
const os = require('os');
const path = require('path');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const axios = require('axios');
const { sign } = require('jsonwebtoken');
const { Sequelize } = require('sequelize');

// ---------------------------------------------------------------------------
// Fixed test data (already exists in ServiceNow; this script never changes it)
// ---------------------------------------------------------------------------
const PLATFORM = 'gate6.servicenowtest';
const SN_HOST = 'dev394876.service-now.com';
const TABLE = 'sn_customerservice_appointment';
const FIELDS = 'sys_id,number,subject,message,start,end,state,task,to_users,sys_created_on';

const ALPHA = { id: '55239ed29785df502edff6fce053af88', name: 'AUTO-TEST Alpha' };
const BRAVO = { id: 'f92312169785df502edff6fce053af31', name: 'AUTO-TEST Bravo' };
const CHARLIE = { id: 'b52312169785df502edff6fce053af74', name: 'AUTO-TEST Charlie' };
const ALPHA_CASE = { sysId: '8e2312169785df502edff6fce053afac', number: 'CS0001016' };

const MSG = {
    created: `Appointment added to case ${ALPHA_CASE.number}.`,
    singleNoCase: 'This contact has no open case in ServiceNow. Open a case in ServiceNow first, then add the appointment.',
    manyNoCase: 'None of these contacts has an open case in ServiceNow. Open a case in ServiceNow first, then add the appointment.',
    noParticipant: 'Please add the ServiceNow contact this appointment is for.',
    confirmed: 'Appointment confirmed.',
    cancelled: 'Appointment cancelled in ServiceNow. It stays on the case.'
};

// Start times (UTC): Dec 14-18 2026, 17:00Z = 9:00 AM Pacific (the instance's time zone).
const T = {
    t2: '2026-12-14T17:00:00.000Z',
    t3: '2026-12-15T18:00:00.000Z',
    t4: '2026-12-16T17:00:00.000Z',
    t5: '2026-12-16T19:00:00.000Z',
    t6: '2026-12-17T17:00:00.000Z',
    t8: '2026-12-15T17:00:00.000Z' // T2 + 1 day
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
        .replace(/("(?:access_token|accessToken|refresh_token|refreshToken|client_secret)"\s*:\s*")[^"]+/gi, '$1***');
}
function show(value, max = 900) {
    const text = redact(value);
    if (text === undefined) return '(no body)';
    return text.length > max ? `${text.slice(0, max)}...` : text;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------
const results = [];
const calls = [];
const created = []; // { sysId, number, label, cancelled }
const notes = [];

function record({ id, sent, expected, actual, pass, evidence }) {
    results.push({ id, sent, expected, actual, pass: !!pass, evidence: evidence || null });
    console.log(`\n[${pass ? 'PASS' : 'FAIL'}] ${id}`);
    console.log(`       sent:     ${sent}`);
    console.log(`       expected: ${expected}`);
    console.log(`       actual:   ${actual}`);
}
function note(text) {
    notes.push(text);
    console.log(`  note: ${text}`);
}

// ---------------------------------------------------------------------------
// Local server (what the extension calls)
// ---------------------------------------------------------------------------
let BASE_URL;
let JWT;

async function local(method, urlPath, { params, data, testId } = {}) {
    const started = Date.now();
    const res = await axios.request({
        method,
        url: `${BASE_URL}${urlPath}`,
        params,
        data,
        headers: { Authorization: `Bearer ${JWT}`, 'Content-Type': 'application/json' },
        validateStatus: () => true,
        timeout: 60000
    });
    calls.push({
        testId: testId || null,
        method: method.toUpperCase(),
        url: redact(`${BASE_URL}${urlPath}`),
        params: params ? redact(params) : null,
        requestBody: data ? redact(data) : null,
        status: res.status,
        responseBody: show(res.data, 1500)
    });
    console.log(`  -> ${method.toUpperCase()} ${urlPath} [${res.status}] (${Date.now() - started}ms)`);
    return res;
}

function messageOf(res) {
    return res?.data?.returnMessage?.message ?? '';
}

// ---------------------------------------------------------------------------
// ServiceNow verification (read-only), with the connector's own token
// ---------------------------------------------------------------------------
let sequelize;
let USER_ID;
let snToken = null;
let snTokenExpiry = 0;

async function readStoredToken() {
    const [rows] = await sequelize.query('select "accessToken" as token, "tokenExpiry" as expiry from users where id = :id', { replacements: { id: USER_ID } });
    snToken = secret(rows[0]?.token || null);
    snTokenExpiry = rows[0]?.expiry ? new Date(rows[0].expiry).getTime() : 0;
}

async function snHeaders() {
    if (!snToken || snTokenExpiry - Date.now() < 60000) {
        // An expired token is refreshed (and saved) by the server on its next call for this user.
        await local('get', '/appointments', { params: { range: { startDate: '2026-12-14', endDate: '2026-12-14' } }, testId: 'token-refresh' });
        await readStoredToken();
    }
    return { Authorization: `Bearer ${snToken}`, Accept: 'application/json' };
}

async function snGet(p, params) {
    let res = await axios.get(`https://${SN_HOST}/api/now/${p}`, { headers: await snHeaders(), params, validateStatus: () => true });
    if (res.status === 401) {
        snToken = null;
        res = await axios.get(`https://${SN_HOST}/api/now/${p}`, { headers: await snHeaders(), params, validateStatus: () => true });
    }
    return res;
}

async function snRecord(sysId) {
    const res = await snGet(`table/${TABLE}/${sysId}`, { sysparm_display_value: 'all', sysparm_exclude_reference_link: true, sysparm_fields: FIELDS });
    if (res.status !== 200) return { __httpStatus: res.status, __body: show(res.data, 300) };
    const r = res.data.result;
    const v = (f) => (f && typeof f === 'object' ? f.value : f) ?? '';
    const d = (f) => (f && typeof f === 'object' ? f.display_value : f) ?? '';
    return {
        sysId: v(r.sys_id),
        number: d(r.number),
        subject: v(r.subject),
        messageRaw: v(r.message),
        message: htmlToText(v(r.message)),
        start: v(r.start),
        end: v(r.end),
        state: v(r.state),
        caseId: v(r.task),
        caseNumber: d(r.task),
        toUsers: String(v(r.to_users) || '').split(',').map(s => s.trim()).filter(Boolean)
    };
}

// sys_ids of the appointments with exactly this subject (to prove a refused create made nothing).
async function snIdsWithSubject(subject) {
    const res = await snGet(`table/${TABLE}`, { sysparm_query: `subject=${subject}`, sysparm_fields: 'sys_id', sysparm_limit: 200 });
    return (res.data?.result || []).map(r => r.sys_id);
}

function htmlToText(html) {
    return String(html || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>\s*<p[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
        .trim();
}

// ServiceNow internal date-time (UTC) for an ISO instant.
function snTime(iso) {
    return new Date(iso).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}
function addMinutes(iso, minutes) {
    return new Date(new Date(iso).getTime() + minutes * 60000).toISOString();
}
function sameSet(a, b) {
    return a.length === b.length && a.every(x => b.includes(x));
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
async function bootstrap() {
    BASE_URL = process.env.APP_CONNECT_BASE_URL || `http://${process.env.APP_HOST || 'localhost'}:${process.env.PORT || '6066'}`;
    if (!process.env.APP_SERVER_SECRET_KEY) throw new Error('APP_SERVER_SECRET_KEY missing from .env');
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL missing from .env');
    secret(process.env.APP_SERVER_SECRET_KEY);

    sequelize = new Sequelize(process.env.DATABASE_URL, { logging: false, dialectOptions: { ssl: { require: true, rejectUnauthorized: false } } });
    const wanted = process.env.SN_TEST_USER_ID;
    const [rows] = await sequelize.query(
        wanted
            ? 'select id, platform, hostname from users where id = :id'
            : 'select id, platform, hostname from users where platform = :platform and hostname = :host and "accessToken" is not null order by "updatedAt" desc limit 1',
        { replacements: { id: wanted, platform: PLATFORM, host: SN_HOST } }
    );
    if (!rows.length) throw new Error(`No ${PLATFORM} user for ${SN_HOST} found in the database.`);
    const user = rows[0];
    // --- hard safety gate: the test instance only ---------------------------
    if (user.platform !== PLATFORM || String(user.hostname).toLowerCase() !== SN_HOST) {
        throw new Error(`Refusing to run: user is ${user.platform} on ${user.hostname}, not ${PLATFORM} on ${SN_HOST}.`);
    }
    USER_ID = user.id;
    JWT = secret(sign({ id: user.id, platform: user.platform }, process.env.APP_SERVER_SECRET_KEY, { expiresIn: '2h' }));

    console.log('ServiceNow appointments e2e');
    console.log(`  server:    ${BASE_URL}`);
    console.log(`  connector: ${user.platform}  user: ${user.id}`);
    console.log(`  instance:  ${SN_HOST}`);
    console.log('  jwt / tokens: *** (never printed)');
}

async function preflight() {
    const alive = await axios.get(`${BASE_URL}/serverVersionInfo`, { validateStatus: () => true, timeout: 10000 })
        .catch(e => ({ status: 0, data: e.message }));
    if (alive.status !== 200) throw new Error(`Local server not reachable at ${BASE_URL} (status ${alive.status}).`);
    await readStoredToken();

    // The test data must be as described; stop rather than test against something else.
    const caseRes = await snGet(`table/sn_customerservice_case/${ALPHA_CASE.sysId}`, { sysparm_fields: 'number,active,contact' });
    const c = caseRes.data?.result;
    if (caseRes.status !== 200 || c?.number !== ALPHA_CASE.number || c?.active !== 'true' || (c?.contact?.value || c?.contact) !== ALPHA.id) {
        throw new Error(`STOP: case ${ALPHA_CASE.number} is not an open case for AUTO-TEST Alpha (HTTP ${caseRes.status} ${show(c, 200)}).`);
    }
    for (const contact of [BRAVO, CHARLIE]) {
        const open = await snGet('table/sn_customerservice_case', { sysparm_query: `active=true^contact=${contact.id}`, sysparm_fields: 'number', sysparm_limit: 5 });
        if ((open.data?.result || []).length) {
            throw new Error(`STOP: ${contact.name} has open case(s) ${(open.data.result).map(x => x.number).join(', ')}; T4/T5 need a contact without one.`);
        }
    }
    console.log(`  case ${ALPHA_CASE.number}: open, contact AUTO-TEST Alpha - OK; Bravo and Charlie have no open case - OK`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
const t2 = { id: null, start: T.t2, duration: 60 };
const t3 = { id: null };

async function createViaServer({ testId, title, summary, startIso, durationMinutes, contacts, label }) {
    const payload = { title, summary, startTimeUtc: startIso, durationMinutes };
    if (contacts) payload.contacts = contacts.map(c => ({ id: c.id, type: 'Contact', name: c.name }));
    const res = await local('post', '/appointments', { data: { payload }, testId });
    if (res.status === 200 && res.data?.successful && res.data?.appointmentId) {
        const rec = await snRecord(res.data.appointmentId);
        created.push({ sysId: res.data.appointmentId, number: rec.number || '?', label: label || testId, cancelled: false });
        return { res, rec };
    }
    return { res, rec: null };
}

async function T1_list() {
    const range = { startDate: '2026-12-01', endDate: '2026-12-31' };
    const res = await local('get', '/appointments', { params: { range }, testId: 'T1' });
    const ok = res.status === 200 && res.data?.successful === true && Array.isArray(res.data?.appointments);
    const list = ok ? res.data.appointments : [];
    const outside = list.filter(a => a.startTimeUtc < '2026-12-01T00:00:00' || a.startTimeUtc >= '2027-01-01T00:00:00');
    const shape = list[0] ? ['id', 'title', 'startTimeUtc', 'durationMinutes', 'status'].filter(f => list[0][f] === undefined) : [];
    record({
        id: 'T1',
        sent: 'GET /appointments range[startDate]=2026-12-01 range[endDate]=2026-12-31',
        expected: 'HTTP 200, successful=true, appointments array, all starts inside Dec 2026, each with id/title/startTimeUtc/durationMinutes/status',
        actual: ok
            ? `HTTP 200, ${list.length} appointment(s); ${outside.length} outside the range; ${shape.length ? `missing fields: ${shape.join(', ')}` : 'shape OK'}`
            : `HTTP ${res.status} ${show(res.data, 300)}`,
        pass: ok && outside.length === 0 && shape.length === 0
    });
}

async function T2_create() {
    const { res, rec } = await createViaServer({
        testId: 'T2', title: 'AUTO-TEST T2', summary: 'line one\nline two', startIso: T.t2, durationMinutes: 60, contacts: [ALPHA], label: 'T2 [Alpha]'
    });
    const msg = messageOf(res);
    if (!rec) {
        record({ id: 'T2', sent: `POST [Alpha] ${T.t2} 60 min`, expected: MSG.created, actual: `HTTP ${res.status} successful=${res.data?.successful} "${msg}"`, pass: false, evidence: show(res.data, 800) });
        return;
    }
    t2.id = res.data.appointmentId;
    const checks = {
        message: msg === MSG.created,
        case: rec.caseId === ALPHA_CASE.sysId && rec.caseNumber === ALPHA_CASE.number,
        toUsers: sameSet(rec.toUsers, [ALPHA.id]),
        state: rec.state === 'ready',
        subject: rec.subject === 'AUTO-TEST T2',
        notes: rec.message === 'line one\nline two',
        start: rec.start === snTime(T.t2),
        end: rec.end === snTime(addMinutes(T.t2, 60)),
        returnedStart: res.data?.appointment?.startTimeUtc === T.t2
    };
    const failed = Object.keys(checks).filter(k => !checks[k]);
    record({
        id: 'T2',
        sent: `POST /appointments [Alpha] "AUTO-TEST T2", notes "line one\\nline two", ${T.t2}, 60 min`,
        expected: `"${MSG.created}"; task=${ALPHA_CASE.number}; to_users=Alpha; state=ready; message both lines; start ${snTime(T.t2)} / end ${snTime(addMinutes(T.t2, 60))} UTC`,
        actual: `"${msg}"; ${rec.number}: task=${rec.caseNumber}, to_users=${rec.toUsers.length} user(s), state=${rec.state}, subject=${JSON.stringify(rec.subject)}, message=${JSON.stringify(rec.message)}, start=${rec.start}, end=${rec.end} UTC`
            + (failed.length ? ` | failed checks: ${failed.join(', ')}` : ''),
        pass: failed.length === 0,
        evidence: failed.length ? `raw message ${JSON.stringify(rec.messageRaw)}; response ${show(res.data, 600)}` : null
    });
}

async function T3_twoParticipants() {
    const { res, rec } = await createViaServer({
        testId: 'T3', title: 'AUTO-TEST T3', summary: 'automation', startIso: T.t3, durationMinutes: 60, contacts: [BRAVO, ALPHA], label: 'T3 [Bravo, Alpha]'
    });
    if (!rec) {
        record({ id: 'T3', sent: 'POST [Bravo, Alpha]', expected: `on ${ALPHA_CASE.number}, to_users = both`, actual: `HTTP ${res.status} "${messageOf(res)}"`, pass: false, evidence: show(res.data, 800) });
        return;
    }
    t3.id = res.data.appointmentId;
    const ok = rec.caseNumber === ALPHA_CASE.number && sameSet(rec.toUsers, [BRAVO.id, ALPHA.id]) && messageOf(res) === MSG.created;
    record({
        id: 'T3',
        sent: `POST /appointments [Bravo, Alpha] "AUTO-TEST T3", ${T.t3}`,
        expected: `"${MSG.created}"; task=${ALPHA_CASE.number}; to_users = Bravo and Alpha`,
        actual: `"${messageOf(res)}"; ${rec.number}: task=${rec.caseNumber}, to_users=[${rec.toUsers.map(id => (id === ALPHA.id ? 'Alpha' : id === BRAVO.id ? 'Bravo' : id)).join(', ')}]`,
        pass: ok
    });
}

async function refusedCreate({ id, contacts, title, startIso, expectedMessage, sentLabel }) {
    const before = await snIdsWithSubject(title);
    const { res } = await createViaServer({ testId: id, title, summary: 'automation', startIso, durationMinutes: 60, contacts, label: `${id} (should have been refused)` });
    const after = await snIdsWithSubject(title);
    const newIds = after.filter(x => !before.includes(x));
    const msg = messageOf(res);
    record({
        id,
        sent: `POST /appointments ${sentLabel} "${title}"`,
        expected: `successful=false, "${expectedMessage}", no record created`,
        actual: `HTTP ${res.status} successful=${res.data?.successful}, "${msg}"; new records with that subject: ${newIds.length}`,
        pass: res.status === 200 && res.data?.successful === false && msg === expectedMessage && newIds.length === 0,
        evidence: show(res.data, 600)
    });
}

async function T4_singleNoCase() {
    await refusedCreate({ id: 'T4', contacts: [BRAVO], title: 'AUTO-TEST T4', startIso: T.t4, expectedMessage: MSG.singleNoCase, sentLabel: '[Bravo]' });
}

async function T5_manyNoCase() {
    await refusedCreate({ id: 'T5', contacts: [BRAVO, CHARLIE], title: 'AUTO-TEST T5', startIso: T.t5, expectedMessage: MSG.manyNoCase, sentLabel: '[Bravo, Charlie]' });
}

async function T6_noParticipant() {
    await refusedCreate({ id: 'T6a', contacts: null, title: 'AUTO-TEST T6', startIso: T.t6, expectedMessage: MSG.noParticipant, sentLabel: '(no contacts field)' });
    await refusedCreate({ id: 'T6b', contacts: [], title: 'AUTO-TEST T6', startIso: T.t6, expectedMessage: MSG.noParticipant, sentLabel: '(contacts: [])' });
}

async function T7_edit() {
    if (!t2.id) return record({ id: 'T7', sent: '-', expected: 'edit T2', actual: 'skipped - T2 did not create an appointment', pass: false });

    // T7a: the description exactly as refresh returned it, with only the title changed.
    const refreshed = await local('get', `/appointments/${t2.id}/refresh`, { testId: 'T7' });
    const shownDescription = refreshed.data?.appointment?.description;
    const resA = await local('patch', `/appointments/${t2.id}`, { testId: 'T7', data: { patch: { title: 'AUTO-TEST T2 edited', summary: shownDescription } } });
    const recA = await snRecord(t2.id);
    record({
        id: 'T7a',
        sent: `PATCH {title "AUTO-TEST T2 edited", summary = refresh's description ${JSON.stringify(shownDescription)}}`,
        expected: 'subject "AUTO-TEST T2 edited"; message stays "line one\\nline two" (no "ServiceNow case:" line)',
        actual: `HTTP ${resA.status} successful=${resA.data?.successful}; subject=${JSON.stringify(recA.subject)}; message=${JSON.stringify(recA.message)}`,
        pass: resA.status === 200 && resA.data?.successful === true && recA.subject === 'AUTO-TEST T2 edited' && recA.message === 'line one\nline two',
        evidence: /ServiceNow case:/.test(recA.message) ? 'The display-only "ServiceNow case:" line was saved into Message.' : null
    });

    // T7b: new notes typed into the same box, which still ends with the case line.
    const listed = await local('get', '/appointments', { params: { range: { startDate: '2026-12-14', endDate: '2026-12-14' } }, testId: 'T7' });
    const fromList = (listed.data?.appointments || []).find(a => a.id === t2.id);
    const caseLine = (fromList?.description || '').split('\n').find(l => l.startsWith('ServiceNow case:')) || '';
    const typed = `line three\nline four${caseLine ? `\n${caseLine}` : ''}`;
    const resB = await local('patch', `/appointments/${t2.id}`, { testId: 'T7', data: { patch: { title: 'AUTO-TEST T2 edited', summary: typed } } });
    const recB = await snRecord(t2.id);
    record({
        id: 'T7b',
        sent: `PATCH {summary ${JSON.stringify(typed)}} (notes edited in the box the list shows)`,
        expected: 'message "line three\\nline four" only',
        actual: `HTTP ${resB.status} successful=${resB.data?.successful}; message=${JSON.stringify(recB.message)}; list entry found: ${!!fromList}`,
        pass: resB.status === 200 && resB.data?.successful === true && recB.message === 'line three\nline four' && !!fromList
    });
}

async function T8_reschedule() {
    if (!t2.id) return record({ id: 'T8', sent: '-', expected: 'reschedule T2', actual: 'skipped - T2 did not create an appointment', pass: false });
    const res = await local('patch', `/appointments/${t2.id}`, { testId: 'T8', data: { patch: { startTimeUtc: T.t8, durationMinutes: 90 } } });
    const rec = await snRecord(t2.id);
    const ok = res.status === 200 && res.data?.successful === true && rec.start === snTime(T.t8) && rec.end === snTime(addMinutes(T.t8, 90))
        && res.data?.appointment?.durationMinutes === 90 && res.data?.appointment?.startTimeUtc === T.t8;
    record({
        id: 'T8',
        sent: `PATCH {startTimeUtc ${T.t8} (+1 day), durationMinutes 90}`,
        expected: `start ${snTime(T.t8)}, end ${snTime(addMinutes(T.t8, 90))} UTC; returned duration 90`,
        actual: `HTTP ${res.status} successful=${res.data?.successful}; start ${rec.start}, end ${rec.end} UTC; returned start ${res.data?.appointment?.startTimeUtc}, duration ${res.data?.appointment?.durationMinutes}`,
        pass: ok
    });
    if (ok) { t2.start = T.t8; t2.duration = 90; }
}

async function T9_confirm() {
    if (!t2.id) return record({ id: 'T9', sent: '-', expected: 'confirm T2', actual: 'skipped - T2 did not create an appointment', pass: false });
    const res = await local('post', `/appointments/${t2.id}/confirm`, { testId: 'T9', data: {} });
    const rec = await snRecord(t2.id);
    const listed = await local('get', '/appointments', { params: { range: { startDate: '2026-12-15', endDate: '2026-12-15' } }, testId: 'T9' });
    const entry = (listed.data?.appointments || []).find(a => a.id === t2.id);
    record({
        id: 'T9a',
        sent: 'POST /appointments/:id/confirm',
        expected: `"${MSG.confirmed}"; subject "[Confirmed] AUTO-TEST T2 edited"; list shows status confirmed, title without the prefix`,
        actual: `HTTP ${res.status} "${messageOf(res)}"; subject=${JSON.stringify(rec.subject)}; list: status=${entry?.status}, title=${JSON.stringify(entry?.title)}`,
        pass: messageOf(res) === MSG.confirmed && rec.subject === '[Confirmed] AUTO-TEST T2 edited' && entry?.status === 'confirmed' && entry?.title === 'AUTO-TEST T2 edited'
    });

    const res2 = await local('patch', `/appointments/${t2.id}`, { testId: 'T9', data: { patch: { title: 'AUTO-TEST T2 edited again' } } });
    const rec2 = await snRecord(t2.id);
    record({
        id: 'T9b',
        sent: 'PATCH {title "AUTO-TEST T2 edited again"} on the confirmed appointment',
        expected: 'subject "[Confirmed] AUTO-TEST T2 edited again"; still confirmed',
        actual: `HTTP ${res2.status} successful=${res2.data?.successful}; subject=${JSON.stringify(rec2.subject)}; returned status ${res2.data?.appointment?.status}`,
        pass: rec2.subject === '[Confirmed] AUTO-TEST T2 edited again' && res2.data?.appointment?.status === 'confirmed'
    });
}

// Cancelled in ServiceNow, record kept: State Cancelled ('state'), or the "[Cancelled] " subject
// prefix ('marked'). A missing record (404) is NOT a cancel any more: cancel must never delete.
function cancelledInServiceNow(rec) {
    if (rec.__httpStatus) return null;
    if (rec.state === 'cancelled') return 'state';
    if (rec.subject.startsWith('[Cancelled] ')) return 'marked';
    return null;
}

async function T10_cancel() {
    const outcomes = {};
    for (const target of [{ label: 'T2', id: t2.id, title: 'AUTO-TEST T2 edited again' }, { label: 'T3', id: t3.id, title: 'AUTO-TEST T3' }]) {
        if (!target.id) {
            record({ id: `T10-${target.label}`, sent: '-', expected: 'cancel', actual: `skipped - ${target.label} did not create an appointment`, pass: false });
            continue;
        }
        const res = await local('post', `/appointments/${target.id}/cancel`, { testId: 'T10', data: {} });
        const rec = await snRecord(target.id);
        const outcome = cancelledInServiceNow(rec);
        outcomes[target.id] = outcome;
        const msg = messageOf(res);
        const ok = res.data?.successful === true && msg === MSG.cancelled && (
            outcome === 'state'
            || (outcome === 'marked' && rec.subject === `[Cancelled] ${target.title}`)
        );
        record({
            id: `T10-${target.label}`,
            sent: `POST /appointments/${target.label}/cancel`,
            expected: `"${MSG.cancelled}"; record kept on its case with state=cancelled, or (State read-only) subject "[Cancelled] ${target.title}"; never deleted`,
            actual: `HTTP ${res.status} successful=${res.data?.successful} "${msg}"; ServiceNow: ${rec.__httpStatus ? `HTTP ${rec.__httpStatus}` : `${rec.number} subject=${JSON.stringify(rec.subject)} state=${rec.state}`}`,
            pass: ok
        });
        if (ok) {
            const tracked = created.find(c => c.sysId === target.id);
            if (tracked) tracked.cancelled = true;
        }
    }
    const listed = await local('get', '/appointments', { params: { range: { startDate: '2026-12-14', endDate: '2026-12-18' } }, testId: 'T10' });
    const ids = [t2.id, t3.id].filter(Boolean);
    const entries = (listed.data?.appointments || []).filter(a => ids.includes(a.id));
    record({
        id: 'T10-list',
        sent: 'GET /appointments Dec 14-18 after cancelling',
        expected: 'T2 and T3 no longer listed (cancelled appointments are left out of the list)',
        actual: listed.status === 200
            ? (entries.length ? `${entries.length} still listed: ${entries.map(e => `${JSON.stringify(e.title)} ${e.status}`).join(', ')}` : 'not listed')
            : `HTTP ${listed.status}`,
        pass: listed.status === 200 && listed.data?.successful === true && entries.length === 0
    });

    // Cancelling again (e.g. a second click) must not be an error, and must not change anything.
    if (t2.id) {
        const again = await local('post', `/appointments/${t2.id}/cancel`, { testId: 'T10', data: {} });
        const rec = await snRecord(t2.id);
        const expectedMsg = 'Appointment was already cancelled.';
        record({
            id: 'T10-again',
            sent: 'POST /appointments/T2/cancel a second time',
            expected: `successful=true, "${expectedMsg}", no change`,
            actual: `HTTP ${again.status} successful=${again.data?.successful} "${messageOf(again)}"; ServiceNow: ${rec.__httpStatus ? `HTTP ${rec.__httpStatus}` : `subject=${JSON.stringify(rec.subject)}`}`,
            pass: again.data?.successful === true && messageOf(again) === expectedMsg && !rec.__httpStatus
                && (outcomes[t2.id] === 'state' ? rec.state === 'cancelled' : rec.subject === '[Cancelled] AUTO-TEST T2 edited again')
        });
    }
}

async function T11_refresh() {
    for (const target of [{ label: 'T2', id: t2.id }, { label: 'T3', id: t3.id }]) {
        if (!target.id) continue;
        const res = await local('get', `/appointments/${target.id}/refresh`, { testId: 'T11' });
        const a = res.data?.appointment;
        const rec = await snRecord(target.id);
        const startOk = a && rec.start === snTime(a.startTimeUtc);
        const endOk = a && rec.end === snTime(addMinutes(a.startTimeUtc, a.durationMinutes));
        const ok = res.status === 200 && res.data?.successful === true && a?.id === target.id && startOk && endOk
            && a?.caseNumber === rec.caseNumber
            && a?.title === rec.subject.replace(/^\[Confirmed\] /, '') && a?.notes === rec.message;
        record({
            id: `T11-${target.label}`,
            sent: `GET /appointments/${target.label}/refresh`,
            expected: 'title, notes, start, duration, case and status match the ServiceNow record',
            actual: res.status === 200
                ? `title ${JSON.stringify(a?.title)}, start ${a?.startTimeUtc}, ${a?.durationMinutes} min, case ${a?.caseNumber}, status ${a?.status} | ServiceNow: subject ${JSON.stringify(rec.subject)}, ${rec.start}-${rec.end} UTC, case ${rec.caseNumber}, state ${rec.state}`
                : `HTTP ${res.status} ${show(res.data, 300)}`,
            pass: !!ok
        });
    }
}

// ---------------------------------------------------------------------------
// Cleanup: cancel (never delete) only what this run created
// ---------------------------------------------------------------------------
async function cleanup() {
    console.log('\n--- cleanup (cancel only what this run created) ---');
    for (const appt of created) {
        const rec = await snRecord(appt.sysId);
        if (cancelledInServiceNow(rec)) { appt.cancelled = true; console.log(`  ${appt.number} (${appt.label}) already cancelled (${cancelledInServiceNow(rec)})`); continue; }
        if (rec.__httpStatus) { console.log(`  ${appt.number} (${appt.label}) not readable: HTTP ${rec.__httpStatus}`); continue; }
        const res = await local('post', `/appointments/${appt.sysId}/cancel`, { testId: 'cleanup', data: {} });
        const after = await snRecord(appt.sysId);
        appt.cancelled = !!cancelledInServiceNow(after);
        console.log(`  ${appt.number} (${appt.label}) cancel via server HTTP ${res.status} -> ${appt.cancelled ? 'cancelled' : 'STILL ACTIVE'}`);
    }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------
async function summarize() {
    const pass = results.filter(r => r.pass).length;
    console.log('\n================ SUMMARY ================');
    console.log(`${pass}/${results.length} checks passed`);
    for (const r of results) console.log(` ${r.pass ? 'PASS' : 'FAIL'}  ${r.id.padEnd(9)} ${r.sent}`);
    console.log('\nAppointments created by this run:');
    for (const a of created) {
        const rec = await snRecord(a.sysId).catch(() => ({}));
        const outcome = cancelledInServiceNow(rec);
        console.log(`  ${a.number} (${a.sysId}) - ${a.label} - ${outcome === 'state' ? `cancelled (state cancelled, kept on ${rec.caseNumber})` : outcome === 'marked' ? `cancelled (subject ${JSON.stringify(rec.subject)}, kept on ${rec.caseNumber})` : rec.__httpStatus ? `MISSING in ServiceNow (HTTP ${rec.__httpStatus})` : `NOT CANCELLED: subject ${JSON.stringify(rec.subject)}, state ${rec.state || '?'}`}`);
    }
    if (notes.length) {
        console.log('\nNotes:');
        for (const n of notes) console.log(`  - ${n}`);
    }
    const out = path.join(os.tmpdir(), 'servicenow-appointments-e2e-results.json');
    fs.writeFileSync(out, JSON.stringify({ results, calls, created, notes }, null, 2));
    console.log(`\nMachine-readable results (redacted): ${out}`);
    return pass === results.length;
}

async function main() {
    await bootstrap();
    await preflight();
    await T1_list();
    await T2_create();
    await T3_twoParticipants();
    await T4_singleNoCase();
    await T5_manyNoCase();
    await T6_noParticipant();
    await T7_edit();
    await T8_reschedule();
    await T9_confirm();
    await T11_refresh();
    await T10_cancel();
    await cleanup();
    const allPassed = await summarize();
    await sequelize.close();
    process.exitCode = allPassed ? 0 : 1;
}

main().catch(async (e) => {
    console.error('\nFATAL:', redact(e.message));
    if (e.response) console.error('  HTTP', e.response.status, show(e.response.data, 500));
    try { await cleanup(); } catch (cleanupError) { console.error('  cleanup failed:', redact(cleanupError.message)); }
    try { await summarize(); } catch (summaryError) { console.error('  summary failed:', redact(summaryError.message)); }
    try { await sequelize?.close(); } catch (closeError) { /* ignore */ }
    process.exitCode = 1;
});
