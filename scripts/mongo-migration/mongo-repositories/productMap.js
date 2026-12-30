/**
 * Which Shopify variant each of our SKUs is in a store, and what was last pushed to it
 * (`shopify_product_map`), one row per connection and SKU.
 */
const { collection, oid } = require('./database');

const col = () => collection('shopify_product_map');

const list = (connectionId) => col().find({ connectionId: oid(connectionId) }).toArray();
const listByState = (connectionId, state) => col().find({ connectionId: oid(connectionId), state }).toArray();
const listByShopifyProducts = (connectionId, productIds) => col().find({ connectionId: oid(connectionId), shopifyProductId: { $in: productIds } }).toArray();

/** Creates or changes one row per SKU. @returns {Promise<number>} rows written */
async function upsertMany(connectionId, rows) {
    if (!rows.length) return 0;
    const cid = oid(connectionId);
    const res = await col().bulkWrite(rows.map((row) => ({
        updateOne: {
            filter: { connectionId: cid, sku: row.sku },
            update: { $set: { connectionId: cid, ...row }, $setOnInsert: { createdAt: new Date() } },
            upsert: true
        }
    })), { ordered: false });
    return (res.upsertedCount || 0) + (res.modifiedCount || 0);
}

/** Changes the given fields per SKU; an unknown SKU is skipped. */
async function updateMany(connectionId, updates) {
    if (!updates.length) return;
    const cid = oid(connectionId);
    await col().bulkWrite(updates.map(({ sku, fields }) => ({
        updateOne: { filter: { connectionId: cid, sku }, update: { $set: fields } }
    })), { ordered: false });
}

/** @returns {Promise<number>} rows changed */
async function updateBySkus(connectionId, skus, fields) {
    const res = await col().updateMany({ connectionId: oid(connectionId), sku: { $in: skus } }, { $set: fields });
    return res.modifiedCount || 0;
}

/** @returns {Promise<number>} rows changed */
async function updateByParents(connectionId, parentCodes, state, fields) {
    const res = await col().updateMany({ connectionId: oid(connectionId), parentCode: { $in: parentCodes }, state }, { $set: fields });
    return res.modifiedCount || 0;
}

/** @returns {Promise<Array<{state:string|null, count:number}>>} */
const countByState = (connectionId) => col().aggregate([
    { $match: { connectionId: oid(connectionId) } },
    { $group: { _id: '$state', count: { $sum: 1 } } },
    { $project: { _id: 0, state: '$_id', count: 1 } }
]).toArray();

/** @returns {Promise<number>} rows deleted */
async function removeBySkus(connectionId, skus) {
    const res = await col().deleteMany({ connectionId: oid(connectionId), sku: { $in: skus } });
    return res.deletedCount || 0;
}

/* The old service had no such list; it is here so the present code runs on MongoDB in the tests. */
const unfinished = () => collection('shopify_unfinished_products');
const listUnfinished = (connectionId) => unfinished().find({ connectionId: oid(connectionId) }).toArray();
const removeUnfinished = (connectionId, scopeId, parentCodes) => unfinished().deleteMany({ connectionId: oid(connectionId), scopeId, parentCode: { $in: parentCodes } });
const updateUnfinished = (connectionId, scopeId, parentCode, fields) => unfinished().updateMany({ connectionId: oid(connectionId), scopeId, parentCode }, { $set: fields });
async function saveUnfinished(connectionId, scopeId, products) {
    await removeUnfinished(connectionId, scopeId, products.map((p) => p.parentCode));
    await unfinished().insertMany(products.map((p) => ({ ...p, scopeId, connectionId: oid(connectionId) })));
}

const removeByConnection = async (connectionId) => {
    await unfinished().deleteMany({ connectionId: oid(connectionId) });
    return col().deleteMany({ connectionId: oid(connectionId) });
};

module.exports = {
    list, listByState, listByShopifyProducts, upsertMany, updateMany, updateBySkus, updateByParents, countByState, removeBySkus, removeByConnection,
    listUnfinished, saveUnfinished, updateUnfinished, removeUnfinished
};
