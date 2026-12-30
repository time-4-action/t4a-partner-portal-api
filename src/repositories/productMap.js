/**
 * Which Shopify variant each of our SKUs is in a store, and what was last pushed to it
 * (`shopify_product_map`), one row per connection and SKU.
 */
const { sql, lock, withoutTimeLimit, retryRead } = require('../db');
const { json, texts } = require('../db/table');
const { shopify_product_map: table, shopify_unfinished_products: unfinished } = require('../db/tables');

const idOf = (connectionId) => String(connectionId).toLowerCase();
const of = (connectionId) => sql`connection_id = ${idOf(connectionId)}`;

/**
 * Writers of one store's map take turns, so a SKU never gets two rows and writers never block each other.
 * They have no time limit: a push writes here between its steps, and must not stop halfway.
 */
const writers = (connectionId) => `${table.name}:${idOf(connectionId)}`;
const write = (connectionId, run) => sql.begin(async (tx) => {
    await withoutTimeLimit(tx);
    await lock(tx, writers(connectionId));
    return run({ db: tx });
});

const list = (connectionId) => table.find(of(connectionId));
const listByState = (connectionId, state) => table.find(sql`${of(connectionId)} AND state = ${state}`);
const listByShopifyProducts = (connectionId, productIds) => table.find(sql`${of(connectionId)} AND shopify_product_id = ANY(${texts(productIds)})`);

/** Creates or changes one row per SKU. @returns {Promise<number>} rows written, also those that already were the same */
async function upsertMany(connectionId, rows) {
    const { created, updated } = await table.writeByKey(rows.map((row) => ({
        key: row.sku, set: { ...row, connectionId: idOf(connectionId) }, defaults: { createdAt: new Date() }
    })), { column: 'sku', within: of(connectionId), subject: writers(connectionId), timeLimit: false });
    return created + updated;
}

/** Changes the given fields per SKU; an unknown SKU is skipped. */
async function updateMany(connectionId, updates) {
    await table.writeByKey(updates.map(({ sku, fields }) => ({ key: sku, set: fields })), {
        column: 'sku', within: of(connectionId), subject: writers(connectionId), insert: false, timeLimit: false
    });
}

/** @returns {Promise<number>} rows changed */
const updateBySkus = (connectionId, skus, fields) => write(connectionId, (tx) => table.updateCount(
    sql`${of(connectionId)} AND sku = ANY(${texts(skus)})`, fields, tx
));

/** @returns {Promise<number>} rows changed */
const updateByParents = (connectionId, parentCodes, state, fields) => write(connectionId, (tx) => table.updateCount(
    sql`${of(connectionId)} AND parent_code = ANY(${texts(parentCodes)}) AND state = ${state}`, fields, tx
));

/** @returns {Promise<Array<{state:string|null, count:number}>>} */
const countByState = (connectionId) => retryRead(() => sql`
    SELECT state, count(*)::int AS count FROM shopify_product_map WHERE ${of(connectionId)} GROUP BY state ORDER BY min(seq)`);

/** @returns {Promise<number>} rows deleted */
const removeBySkus = async (connectionId, skus) => (await write(connectionId, (tx) => table.remove(
    sql`${of(connectionId)} AND sku = ANY(${texts(skus)})`, tx
))).length;

/* ── Listings that are being created ── */

const unfinishedOf = (connectionId, scopeId, parentCodes) => sql`${of(connectionId)}
    AND doc -> 'scopeId' = ${json(scopeId)} AND doc ->> 'parentCode' = ANY(${texts(parentCodes.map(String))})`;

const listUnfinished = (connectionId) => unfinished.find(of(connectionId));
const removeUnfinished = (connectionId, scopeId, parentCodes) => write(connectionId, (tx) => unfinished.remove(unfinishedOf(connectionId, scopeId, parentCodes), tx));
const updateUnfinished = (connectionId, scopeId, parentCode, fields) => write(connectionId, (tx) => unfinished.updateCount(unfinishedOf(connectionId, scopeId, [parentCode]), fields, tx));
const saveUnfinished = (connectionId, scopeId, products) => write(connectionId, async (tx) => {
    await unfinished.remove(unfinishedOf(connectionId, scopeId, products.map((p) => p.parentCode)), tx);
    await unfinished.insertMany(products.map((p) => ({ ...p, scopeId, connectionId: idOf(connectionId) })), tx);
});

const removeByConnection = (connectionId) => write(connectionId, async (tx) => {
    await unfinished.remove(of(connectionId), tx);
    return table.remove(of(connectionId), tx);
});

module.exports = {
    list, listByState, listByShopifyProducts, upsertMany, updateMany, updateBySkus, updateByParents, countByState, removeBySkus, removeByConnection,
    listUnfinished, saveUnfinished, updateUnfinished, removeUnfinished
};
