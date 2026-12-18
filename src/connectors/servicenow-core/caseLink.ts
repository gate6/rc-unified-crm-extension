// @ts-nocheck
// Link a logged call (interaction) to the contact's Customer Service (CSM) case.
//
// Agreed rules for picking the case:
//   1. One open case            -> that case.
//   2. Several open cases       -> the one assigned to the agent who handled the call;
//                                  otherwise the most recently updated one.
//   3. No open case             -> a case closed/resolved in the last N days (most recent).
//   4. Nothing found            -> no link; the call stays on the contact only (as before).
//
// Linking never fails the call log: any error (no CSM plugin, no access, bad data) is logged and
// the call is kept on the contact.
const moment = require('moment');

const CASE_TABLE = 'sn_customerservice_case';
const DEFAULT_RECENT_CLOSED_DAYS = 3;
const CASE_FIELDS = 'sys_id,number,short_description,active,assigned_to,contact,sys_updated_on,sys_mod_count,closed_at,resolved_at';

const REASON_TEXT = {
    only_open_case: "This is the contact's only open case.",
    assigned_to_agent: 'Open case assigned to the agent who handled the call.',
    most_recently_updated: 'Most recently updated open case for the contact.',
    recently_closed: 'The contact had no open case; this case was closed or resolved recently.'
};

// Whether linking is on is decided per company by the caller (companies.caseLinking, off by
// default — see companySettings.ts) and passed in as `enabled`.

function recentClosedDays() {
    const days = Number(process.env.SERVICENOW_CASE_RECENT_CLOSED_DAYS);
    return Number.isFinite(days) && days >= 0 ? days : DEFAULT_RECENT_CLOSED_DAYS;
}

// ServiceNow returns dates as 'YYYY-MM-DD HH:mm:ss' in UTC.
function parseSnDate(value) {
    if (!value) return null;
    const parsed = moment.utc(value, 'YYYY-MM-DD HH:mm:ss', true);
    return parsed.isValid() ? parsed : null;
}

function isActive(caseRecord) {
    return caseRecord?.active === true || String(caseRecord?.active).toLowerCase() === 'true';
}

function updatedAt(caseRecord) {
    return parseSnDate(caseRecord?.sys_updated_on)?.valueOf() ?? 0;
}

function byMostRecentlyUpdated(a, b) {
    return updatedAt(b) - updatedAt(a);
}

// Pure selection, so the rules are easy to test. Returns { caseRecord, reason } or null.
function selectCaseForCall({ cases, contactId, agentId, now = moment.utc(), closedWithinDays = DEFAULT_RECENT_CLOSED_DAYS }) {
    // Keep only cases that really belong to this contact. ServiceNow silently drops a query
    // condition it can't apply, which would otherwise widen the result to unrelated cases.
    const ownCases = (cases || []).filter(c => c?.sys_id && contactId && String(c.contact) === String(contactId));

    const openCases = ownCases.filter(isActive).sort(byMostRecentlyUpdated);
    if (openCases.length === 1) {
        return { caseRecord: openCases[0], reason: 'only_open_case' };
    }
    if (openCases.length > 1) {
        const agentCases = agentId ? openCases.filter(c => String(c.assigned_to) === String(agentId)) : [];
        if (agentCases.length > 0) {
            return { caseRecord: agentCases[0], reason: 'assigned_to_agent' };
        }
        return { caseRecord: openCases[0], reason: 'most_recently_updated' };
    }

    const cutoff = moment.utc(now).subtract(closedWithinDays, 'days');
    const recentlyClosed = ownCases
        .filter(c => !isActive(c))
        .map(c => ({ caseRecord: c, closedOn: parseSnDate(c.closed_at) || parseSnDate(c.resolved_at) || parseSnDate(c.sys_updated_on) }))
        .filter(item => item.closedOn && item.closedOn.isSameOrAfter(cutoff))
        .sort((a, b) => b.closedOn.valueOf() - a.closedOn.valueOf());
    if (recentlyClosed.length > 0) {
        return { caseRecord: recentlyClosed[0].caseRecord, reason: 'recently_closed' };
    }
    return null;
}

async function findCasesForContact({ client, hostname, authHeader, contactId }) {
    const query = `contact=${contactId}^ORDERBYDESCsys_updated_on`;
    const response = await client.get(
        `https://${hostname}/api/now/table/${CASE_TABLE}?sysparm_query=${encodeURIComponent(query)}&sysparm_fields=${CASE_FIELDS}&sysparm_exclude_reference_link=true&sysparm_limit=100`,
        { headers: { Authorization: authHeader }, _operation: 'findCasesForContact' }
    );
    return response.data?.result || [];
}

// Display name of a ServiceNow user, or '' if it can't be read.
async function findUserName({ client, hostname, authHeader, userId }) {
    if (!userId) return '';
    try {
        const response = await client.get(
            `https://${hostname}/api/now/table/sys_user/${userId}?sysparm_fields=name,user_name`,
            { headers: { Authorization: authHeader }, _operation: 'linkCallToCase' }
        );
        const result = response.data?.result;
        return result?.name || result?.user_name || '';
    }
    catch (error) {
        return '';
    }
}

// Recording line for the case note. A link from RingCentral is shown as is (a "(pending...)"
// placeholder is replaced later by addCallUpdateToLinkedCases). When RingCentral sent no link but
// the recording file was attached to the interaction, point to that attachment.
function recordingLine({ callLog, interactionNumber, recordingAttached }) {
    const link = callLog?.recording?.link;
    if (link) return `Recording: ${link}`;
    if (recordingAttached) return `Recording: attached to interaction ${interactionNumber || ''}`.trim();
    return '';
}

function buildCaseWorkNote({ callLog, agentName, interactionNumber, reason, closedWithinDays, includeRecording = true, recordingAttached = false }) {
    const lines = [`RingCentral call linked to this case`];
    if (interactionNumber) lines.push(`Interaction: ${interactionNumber}`);
    if (callLog?.direction) lines.push(`Direction: ${callLog.direction}`);
    if (callLog?.startTime) lines.push(`Start time (UTC): ${moment.utc(callLog.startTime).format('YYYY-MM-DD HH:mm:ss')}`);
    if (callLog?.duration !== undefined && callLog?.duration !== null) lines.push(`Duration: ${callLog.duration} seconds`);
    if (callLog?.result) lines.push(`Result: ${callLog.result}`);
    if (agentName) lines.push(`Agent: ${agentName}`);
    if (includeRecording) {
        const line = recordingLine({ callLog, interactionNumber, recordingAttached });
        if (line) lines.push(line);
    }
    const reasonText = reason === 'recently_closed'
        ? `The contact had no open case; this case was closed or resolved in the last ${closedWithinDays} day(s).`
        : REASON_TEXT[reason];
    lines.push(`Linked automatically: ${reasonText} If this is the wrong case, remove the link from the case's Interactions list.`);
    return lines.join('\n');
}

// True for the notes this module writes, so the call-log journal readers can skip them.
function isCaseLinkNote(value) {
    return typeof value === 'string' && /^RingCentral call (linked to|recording now available|details updated)/.test(value.trim());
}

// ServiceNow answers 200 but silently drops the write when the record is read-only for the user
// (closed cases are, by default). A saved work note always bumps sys_mod_count, so compare it with
// the value read before the write. If it can't be told, assume the note was saved.
function noteWasSaved(before, after) {
    if (!after) return true;
    const hasCount = v => v !== undefined && v !== null && v !== '';
    if (hasCount(before?.sys_mod_count) && hasCount(after.sys_mod_count)) {
        return Number(after.sys_mod_count) > Number(before.sys_mod_count);
    }
    if (before?.sys_updated_on && after.sys_updated_on) {
        return after.sys_updated_on !== before.sys_updated_on;
    }
    return true;
}

// Finds the right case, links the interaction to it and adds a work note on the case.
// agentId: the ServiceNow user who handled the call, or null when unknown (then the
// "assigned to the agent" rule is skipped). includeRecording follows the user's
// "add recording" setting. Returns { caseSysId, caseNumber, reason } or null. Never throws.
async function linkCallToCase({ enabled, client, hostname, authHeader, interactionSysId, interactionNumber, contactId, agentId, agentName, callLog, includeRecording = true, recordingAttached = false }) {
    if (enabled !== true || !interactionSysId || !contactId) return null;
    const closedWithinDays = recentClosedDays();
    let selected = null;
    try {
        const cases = await findCasesForContact({ client, hostname, authHeader, contactId });
        selected = selectCaseForCall({ cases, contactId, agentId, closedWithinDays });
    }
    catch (error) {
        // Usually the CSM plugin isn't installed or the user can't read cases.
        console.warn('[ServiceNow][caseLink] could not read cases; call stays on the contact:', error?.response?.status || error.message);
        return null;
    }
    if (!selected) return null;

    const { caseRecord, reason } = selected;
    try {
        await client.post(
            `https://${hostname}/api/now/table/interaction_related_record`,
            { interaction: interactionSysId, document_table: CASE_TABLE, document_id: caseRecord.sys_id },
            { headers: { Authorization: authHeader }, _operation: 'linkCallToCase' }
        );
    }
    catch (error) {
        console.warn('[ServiceNow][caseLink] could not link interaction to case:', caseRecord.number, error?.response?.status || error.message);
        return null;
    }

    // RingCentral often omits the agent's name on the call; fall back to the ServiceNow user the
    // interaction is assigned to.
    const resolvedAgentName = agentName || await findUserName({ client, hostname, authHeader, userId: agentId });

    const workNote = buildCaseWorkNote({ callLog, agentName: resolvedAgentName, interactionNumber, reason, closedWithinDays, includeRecording, recordingAttached });
    let caseNoteSaved = false;
    try {
        const response = await client.patch(
            `https://${hostname}/api/now/table/${CASE_TABLE}/${caseRecord.sys_id}`,
            { work_notes: workNote },
            { headers: { Authorization: authHeader }, _operation: 'linkCallToCase' }
        );
        caseNoteSaved = noteWasSaved(caseRecord, response?.data?.result);
        if (!caseNoteSaved) {
            console.warn('[ServiceNow][caseLink] linked, but ServiceNow did not save the case work note (case is read-only, e.g. closed):', caseRecord.number);
        }
    }
    catch (error) {
        // The link exists; only the note is missing.
        console.warn('[ServiceNow][caseLink] linked, but could not add the case work note:', caseRecord.number, error?.response?.status || error.message);
    }

    // The case can't take the note (usually a closed case): keep the call details and the reason on
    // the interaction instead, so the link is still explained.
    if (!caseNoteSaved) {
        const interactionNote = workNote.replace('RingCentral call linked to this case', `RingCentral call linked to case ${caseRecord.number}`)
            + `\nThis note is kept here because ServiceNow does not allow notes on ${caseRecord.number} (closed case).`;
        try {
            await client.patch(
                `https://${hostname}/api/now/table/interaction/${interactionSysId}`,
                { work_notes: interactionNote },
                { headers: { Authorization: authHeader }, _operation: 'linkCallToCase' }
            );
        }
        catch (error) {
            console.warn('[ServiceNow][caseLink] could not add the case link note to the interaction:', interactionSysId, error?.response?.status || error.message);
        }
    }

    console.log('[ServiceNow][caseLink] call linked to case', { interactionSysId, caseNumber: caseRecord.number, reason });
    return { caseSysId: caseRecord.sys_id, caseNumber: caseRecord.number, reason };
}

// Auto-log creates the call log while the call is still going (short duration, early result), and
// the recording often arrives later. When a call-log update brings new final details or a
// recording, post them on the case(s) this interaction is linked to, so the case history matches
// the interaction. Pass only what changed. Returns the case sys_ids that got the note. Never throws.
async function addCallUpdateToLinkedCases({ enabled, client, hostname, authHeader, interactionSysId, interactionNumber, recordingLink, duration, result }) {
    const hasDuration = duration !== undefined && duration !== null && duration !== '';
    if (enabled !== true || !interactionSysId || !(recordingLink || hasDuration || result)) return [];
    let caseIds = [];
    try {
        const query = `interaction=${interactionSysId}^document_table=${CASE_TABLE}`;
        const response = await client.get(
            `https://${hostname}/api/now/table/interaction_related_record?sysparm_query=${encodeURIComponent(query)}&sysparm_fields=interaction,document_table,document_id&sysparm_exclude_reference_link=true`,
            { headers: { Authorization: authHeader }, _operation: 'addRecordingToLinkedCases' }
        );
        // Check the values on each row: ServiceNow drops conditions it can't apply, which
        // would otherwise return unrelated links.
        caseIds = [...new Set((response.data?.result || [])
            .filter(r => String(r.interaction) === String(interactionSysId) && r.document_table === CASE_TABLE && r.document_id)
            .map(r => r.document_id))];
    }
    catch (error) {
        console.warn('[ServiceNow][caseLink] could not read case links for recording:', error?.response?.status || error.message);
        return [];
    }

    const updated = [];
    const note = [
        (hasDuration || result) ? 'RingCentral call details updated' : 'RingCentral call recording now available',
        interactionNumber ? `Interaction: ${interactionNumber}` : '',
        hasDuration ? `Duration: ${duration} seconds` : '',
        result ? `Result: ${result}` : '',
        recordingLink ? `Recording: ${recordingLink}` : ''
    ].filter(Boolean).join('\n');
    for (const caseId of caseIds) {
        try {
            await client.patch(
                `https://${hostname}/api/now/table/${CASE_TABLE}/${caseId}`,
                { work_notes: note },
                { headers: { Authorization: authHeader }, _operation: 'addRecordingToLinkedCases' }
            );
            updated.push(caseId);
        }
        catch (error) {
            console.warn('[ServiceNow][caseLink] could not add the recording note to case:', caseId, error?.response?.status || error.message);
        }
    }
    return updated;
}

// For callers that only have a recording.
function addRecordingToLinkedCases(args) {
    return addCallUpdateToLinkedCases({ ...args, duration: undefined, result: undefined });
}

module.exports = {
    CASE_TABLE,
    selectCaseForCall,
    buildCaseWorkNote,
    isCaseLinkNote,
    linkCallToCase,
    addCallUpdateToLinkedCases,
    addRecordingToLinkedCases
};

export {};
