/**
 * Turns results into comparable JSON. Values that differ on every run (fresh ids, "now", random
 * tokens) become placeholders; everything that carries meaning stays: a Date is told apart from an
 * ISO string, `null` from a missing key, and an encrypted token is shown as what it decrypts to.
 */
const { decryptToken } = require('../../src/services/shopify/crypto.service');

const started = Date.now();
const isNow = (ms) => ms > started - 3 * 86_400_000 && ms < started + 100 * 86_400_000;
const today = new Date(started).toISOString().slice(0, 10);
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g;

const known = new Set();
const keepIds = (value) => { for (const m of JSON.stringify(value).matchAll(/"([0-9a-f]{24})"/g)) known.add(m[1]); };

function text(s) {
    if (/^v1:[^:]+:[^:]+:[^:]*$/.test(s)) return `enc(${decryptToken(s)})`;
    return s
        .replace(/\bstate=[\w-]+\.[\w-]+/g, 'state=<state>')
        .replace(ISO, (d) => (isNow(Date.parse(d)) ? '<now>' : d))
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '<uuid>')
        .replace(/\bsk_t4a_[0-9a-f]+/g, 'sk_t4a_<key>')
        .replace(/\bpk_[0-9a-f]{6}_[0-9a-f]+/g, 'pk_<key>')
        .replace(/\b[0-9a-f]{64}\b/g, '<hash64>')
        .replace(/\bsc_[0-9a-f]{12}\b/g, 'sc_<id>')
        .replace(/\bfeed_([a-z0-9-]+)_[0-9a-f]{8}\b/g, 'feed_$1_<id>')
        .replace(/\bimp_[0-9a-f]{12}\b/g, 'imp_<id>')
        .replace(/\bapi_[0-9a-f]{8}\b/g, 'api_<id>')
        .replace(/\b[0-9a-f]{24}\b/g, (id) => (known.has(id) ? id : '<id>'))
        .replaceAll(today, '<today>');
}

const VOLATILE_NUMBERS = new Set(['durationMs', 'lastDurationMs', 'uptime', 'arrayBuffers', 'external', 'heapTotal', 'heapUsed', 'rss']);
const RANDOM_TEXT = new Set(['last4']);

function normalise(value, key) {
    if (value === undefined) return '<undefined>';
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
        if (VOLATILE_NUMBERS.has(key)) return '<ms>';
        return Number.isFinite(value) ? value : `<${value}>`;
    }
    if (typeof value === 'string') return RANDOM_TEXT.has(key) ? '<random>' : text(value);
    if (value instanceof Date) return { $date: text(value.toISOString()) };
    if (value instanceof Map) return normalise(Object.fromEntries(value), key);
    if (Array.isArray(value)) return value.map((v) => normalise(v));
    if (value._bsontype === 'ObjectId') return text(value.toString());
    return Object.fromEntries(Object.keys(value).sort().map((k) => [text(k), normalise(value[k], k)]));
}

module.exports = { normalise, keepIds };
