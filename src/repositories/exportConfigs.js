/** Partners' export configurations with their owner, access list and API keys (`export_configs`). */
const { sql, retryRead } = require('../db');
const { json } = require('../db/table');
const { apiKeysOf } = require('./apiKeys');
const { export_configs: table } = require('../db/tables');

const own = (id) => sql`id = ${String(id).toLowerCase()}`;
const sharedWith = (entry) => sql`doc -> 'accessList' @> ${json([entry])}`;

const findActiveById = (id) => table.findOne(sql`${own(id)} AND is_active`);

/** Another active configuration of the same owner with this name; `ownerSub` null means ownerless. */
const findActiveByName = (name, ownerSub, exceptId) => table.findOne(sql`
    name = ${name} AND is_active AND owner_sub IS NOT DISTINCT FROM ${ownerSub} ${exceptId ? sql`AND NOT ${own(exceptId)}` : sql``}`);

/** Any field can be sorted by, so values of different types need an order: none, numbers, text, the rest. */
function sortedBy({ field, descending }) {
    const value = field === '_id' ? sql`to_jsonb(id)` : sql`(doc #> ${field.split('.')}::text[])`;
    const direction = descending ? sql`DESC NULLS LAST` : sql`ASC NULLS FIRST`;
    return sql`
        CASE coalesce(jsonb_typeof(${value}), 'null') WHEN 'null' THEN 0 WHEN 'number' THEN 1 WHEN 'string' THEN 2 WHEN 'object' THEN 3 WHEN 'array' THEN 4 ELSE 5 END ${direction},
        CASE WHEN jsonb_typeof(${value}) = 'number' THEN ${value}::numeric END ${direction},
        ${value} #>> '{}' COLLATE "C" ${direction}, seq`;
}

/**
 * Configurations the user may see: ownerless ones, their own, and those shared with them.
 * @param {{ field: string, descending: boolean }} sort any field, also a dotted one
 */
const list = ({ isActive, preset, sub, email, sort, limit }) => table.find(sql`
    is_active = ${isActive} ${preset ? sql`AND doc -> 'preset' = ${json(preset)}` : sql``} AND (
        owner_sub IS NULL
        ${sub ? sql`OR owner_sub = ${sub} OR ${sharedWith({ sub })}` : sql``}
        ${email ? sql`OR ${sharedWith({ email })}` : sql``}
    )`, { order: sortedBy(sort), limit });

/** @returns {Promise<boolean>} */
const remove = async (id) => (await table.remove(own(id))).length > 0;

/** Configurations from before ownership existed get an empty owner, access list and key list. */
const backfillOwners = () => table.updateCount(sql`NOT doc ? 'owner'`, { owner: { sub: null, email: null }, accessList: [], apiKeys: [] });

/* ── Access list ── */

/** @returns {Promise<'added'|'duplicate'|'missing'>} */
async function addAccess(id, entry) {
    const { count } = await sql.begin((tx) => tx`
        UPDATE export_configs SET doc = doc_push(doc, 'accessList', ${json(entry)})
        WHERE ${own(id)} AND NOT coalesce(${sharedWith({ email: entry.email })}, false)`);
    if (count) return 'added';
    return await table.findById(id) ? 'duplicate' : 'missing';
}

/** @returns {Promise<boolean>} whether the configuration exists */
async function removeAccess(id, email) {
    const { count } = await sql.begin((tx) => tx`UPDATE export_configs SET doc = doc_pull(doc, 'accessList', ${json({ email })}) WHERE ${own(id)}`);
    return count > 0;
}

/** Access is granted by e-mail; the first sign-in fills in who that is. */
const claimAccess = async (id, email, sub) => {
    const unclaimed = { email, sub: null };
    await sql.begin((tx) => tx`
        UPDATE export_configs SET doc = doc_set_element(doc, 'accessList', ${json(unclaimed)}, ${json({ sub })})
        WHERE ${own(id)} AND ${sharedWith(unclaimed)}`);
};

/* ── Partner admin ── */

/** @returns {Promise<Array<{ownerSub:string|null, count:number, email:string|null}>>} */
const countByOwner = (subs) => retryRead(() => sql`
    SELECT owner_sub AS "ownerSub", count(*)::int AS count, (array_agg(doc #>> '{owner,email}' ORDER BY seq))[1] AS email
    FROM export_configs WHERE ${subs.length ? sql`owner_sub = ANY(${subs}::text[])` : sql`true`}
    GROUP BY owner_sub ORDER BY min(seq)`);

/** Owned by or shared with the partner, only the fields the admin shows. */
async function listForPartner(sub) {
    const docs = await table.find(sql`owner_sub = ${sub} OR ${sharedWith({ sub })}`, {
        only: ['name', 'description', 'isActive', 'preset', 'createdAt', 'updatedAt', 'owner']
    });
    return docs.map(({ owner, ...doc }) => (owner ? { ...doc, owner: 'sub' in owner ? { sub: owner.sub } : {} } : doc));
}

module.exports = {
    findById: table.findById, findActiveById, findActiveByName, list, insert: table.insert, update: table.updateById, remove,
    backfillOwners, addAccess, removeAccess, claimAccess, ...apiKeysOf(table), countByOwner, listForPartner
};
