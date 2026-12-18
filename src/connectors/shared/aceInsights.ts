// @ts-nocheck
// ACE (AI Conversation Expert, formerly RingSense) insights for connectors whose call log is ONE
// text body that is rebuilt on every update (ServiceTitan and AgencyZoom notes, Monday updates).
//
// ACE data only arrives through server-side logging, as an update after RingCentral has processed
// the recording, so it has to survive every later rebuild of the log. Those rebuilds read the old
// body back with loose regexes ("Transcript:", "Result:", "next line that looks like `Label:`"),
// and an ACE transcript is full of lines like "Agent: Hello". So ACE is written as ONE marked
// block that is taken out of the body before the connector parses its own fields, and put back

const BLOCK_START = 'ACE Insights:';
const BLOCK_END = 'End of ACE Insights';

// `key` is the parameter core passes to createCallLog/updateCallLog; `setting` is App Connect's
// "Call log details" toggle for it, on unless switched off (as in core's call log composer).
const ACE_FIELDS = [
    { key: 'ringSenseSummary', label: 'ACE Summary', setting: 'addCallLogRingSenseRecordingSummary', multiline: true },
    { key: 'ringSenseBulletedSummary', label: 'ACE Bulleted Summary', setting: 'addCallLogRingSenseRecordingBulletedSummary', multiline: true },
    { key: 'ringSenseAIScore', label: 'ACE AI Score', setting: 'addCallLogRingSenseRecordingAIScore', multiline: false },
    { key: 'ringSenseTranscript', label: 'ACE Transcript', setting: 'addCallLogRingSenseRecordingTranscript', multiline: true },
    { key: 'ringSenseLink', label: 'ACE Link', setting: 'addCallLogRingSenseRecordingLink', multiline: false }
];

function isPresent(value) {
    return value != null && String(value).trim() !== '';
}

// Default clean-up: drop markdown bold markers (RingCentral AI text carries them) and trailing
// blank lines. Connectors pass their own sanitizer when they have one.
function defaultClean(value) {
    return String(value).replace(/\*+/g, '').replace(/\n+$/, '');
}

// The ACE values a create/update call carried, keyed by core's parameter names.
function pickAceInsights(params = {}) {
    const insights = {};
    for (const field of ACE_FIELDS) {
        if (isPresent(params[field.key])) {
            insights[field.key] = params[field.key];
        }
    }
    return insights;
}

function hasAceInsights(insights = {}) {
    return ACE_FIELDS.some(field => isPresent(insights[field.key]));
}

// Fresh values win field by field; anything not re-sent keeps its earlier value, so an edit that
// carries no ACE data (a note change, a recording link) never drops what ACE already wrote.
function mergeAceInsights(previous = {}, incoming = {}) {
    const merged = {};
    for (const field of ACE_FIELDS) {
        const value = isPresent(incoming[field.key]) ? incoming[field.key] : previous[field.key];
        if (isPresent(value)) {
            merged[field.key] = value;
        }
    }
    return merged;
}

function matchFieldLine(line) {
    for (const field of ACE_FIELDS) {
        if (field.multiline && line === `${field.label}:`) {
            return { field, value: null };
        }
        if (!field.multiline && line.startsWith(`${field.label}:`)) {
            return { field, value: line.slice(field.label.length + 1).trim() };
        }
    }
    return null;
}

// Splits a plain-text body (newline separated) into the body without the ACE block and the ACE
// values found in it. A body without a block comes back unchanged with no insights.
function extractAceInsights(text) {
    const normalized = String(text ?? '').replace(/\r\n/g, '\n');
    const lines = normalized.split('\n');
    const start = lines.findIndex(line => line.trim() === BLOCK_START);
    if (start === -1) {
        return { text: normalized, insights: {} };
    }
    // Only a complete block is ours: every block this module writes ends with BLOCK_END. Without
    // it, an "ACE Insights:" line an agent happened to type would take the rest of the note with
    // it on the next rebuild.
    const end = lines.findIndex((line, index) => index > start && line.trim() === BLOCK_END);
    if (end === -1) {
        return { text: normalized, insights: {} };
    }

    const insights = {};
    let current = null;
    let buffer = [];
    const flush = () => {
        if (current) {
            const value = buffer.join('\n').trim();
            if (value) insights[current.key] = value;
        }
        current = null;
        buffer = [];
    };
    for (const rawLine of lines.slice(start + 1, end)) {
        const match = matchFieldLine(rawLine.trim());
        if (match) {
            flush();
            if (match.field.multiline) {
                current = match.field;
            } else if (match.value) {
                insights[match.field.key] = match.value;
            }
        } else if (current) {
            buffer.push(rawLine);
        }
    }
    flush();

    const remaining = [...lines.slice(0, start), ...lines.slice(end + 1)]
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/\n+$/, '');
    return { text: remaining, insights };
}

// The block to write, as plain text with newlines, or '' when there is nothing to write. Each
// field is included only when it has a value and its App Connect setting is on.
function buildAceBlock({ user, insights = {}, clean = defaultClean }) {
    const settings = user?.userSettings;
    const sections = [];
    for (const field of ACE_FIELDS) {
        const value = insights[field.key];
        if (!isPresent(value) || !(settings?.[field.setting]?.value ?? true)) {
            continue;
        }
        if (field.multiline) {
            const cleaned = clean(value);
            if (isPresent(cleaned)) {
                sections.push(`${field.label}:\n${cleaned}`);
            }
        } else {
            sections.push(`${field.label}: ${String(value).trim()}`);
        }
    }
    if (sections.length === 0) {
        return '';
    }
    return `${BLOCK_START}\n${sections.join('\n\n')}\n${BLOCK_END}`;
}

exports.ACE_FIELDS = ACE_FIELDS;
exports.ACE_BLOCK_START = BLOCK_START;
exports.ACE_BLOCK_END = BLOCK_END;
exports.pickAceInsights = pickAceInsights;
exports.hasAceInsights = hasAceInsights;
exports.mergeAceInsights = mergeAceInsights;
exports.extractAceInsights = extractAceInsights;
exports.buildAceBlock = buildAceBlock;

export {};
