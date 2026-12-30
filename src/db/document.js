/**
 * How a document is written to and read from a `jsonb` column. Plain JSON, with three additions the
 * application relies on: dates come back as `Date` (the table names which keys hold them), NaN and
 * Infinity survive, and `undefined` is stored as null.
 */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const NOT_FINITE = '$number';

/** Postgres text cannot hold a zero byte or half a surrogate pair. */
const cleanText = (value) => {
    const s = String(value);
    return (s.includes('\0') ? s.replaceAll('\0', '\uFFFD') : s).toWellFormed();
};

function plain(value) {
    if (value === undefined || value === null || typeof value === 'boolean') return value ?? null;
    if (typeof value === 'string') return cleanText(value);
    if (typeof value === 'number') return Number.isFinite(value) ? value : { [NOT_FINITE]: String(value) };
    if (value instanceof Date) return new Date(Number.isNaN(value.getTime()) ? 0 : value).toISOString();
    if (Array.isArray(value)) return Array.from(value, plain);
    if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [cleanText(k), plain(v)]));
    throw new TypeError(`Cannot store a ${typeof value}`);
}

/** A value as the text columns hold it (`doc_text` in migrations.js): the number 12 is not the text "12". */
const columnText = (value) => {
    if (value === null || value === undefined) return null;
    return typeof value === 'string' ? cleanText(value) : `\u0001${encode(value)}`;
};

const encode = (value) => JSON.stringify(plain(value));

/** @param {string[]} dateKeys keys whose ISO values are dates, at any depth */
function reader(dateKeys) {
    const dates = new Set(dateKeys);
    return function read(value) {
        if (value === null || typeof value !== 'object') return value;
        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
                if (typeof value[i] === 'object') value[i] = read(value[i]);
            }
            return value;
        }
        if (NOT_FINITE in value) return Number(value[NOT_FINITE]);
        for (const key in value) {
            const v = value[key];
            if (typeof v === 'object') value[key] = read(v);
            else if (typeof v === 'string' && dates.has(key) && ISO.test(v)) value[key] = new Date(v);
        }
        return value;
    };
}

module.exports = { encode, reader, cleanText, columnText };
