/** Products imported from partners' own feeds (`external_products`), one per feed and `externalId`. */
const { collection, oid } = require('./database');
const { replaceAiCategory, clearAiCategories, OVERVIEW_FIELDS, FACT_FIELDS, NAMED } = require('./productQueries');

const col = () => collection('external_products');

/** @returns {Promise<{created:number, updated:number}>} */
async function upsertMany(feedId, ownerSub, importRunId, docs) {
    if (!docs.length) return { created: 0, updated: 0 };
    const res = await col().bulkWrite(docs.map((d) => ({
        updateOne: {
            filter: { feedId, externalId: d.externalId },
            update: { $set: { ...d, feedId, ownerSub, importRunId, importedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
            upsert: true
        }
    })), { ordered: false });
    return { created: res.upsertedCount || 0, updated: res.modifiedCount || 0 };
}

/** Changes the product and all its variants for everything the given run did not bring. */
async function patchMissingFromRun(feedId, importRunId, patch, variantPatch) {
    const res = await col().updateMany({ feedId, importRunId: { $ne: importRunId } }, [
        { $set: { ...patch, child_products: { $map: { input: '$child_products', as: 'v', in: { $mergeObjects: ['$$v', variantPatch] } } }, importedAt: new Date() } }
    ]);
    return res.modifiedCount || 0;
}
const zeroStockMissingFromRun = (feedId, runId) => patchMissingFromRun(feedId, runId, { stock_amount: 0 }, { stock_amount: 0 });
const delistMissingFromRun = (feedId, runId) => patchMissingFromRun(feedId, runId, { published: false, active: false }, { published: false });

const listPublished = (feedId) => col().find({ feedId, active: true, published: true }).toArray();
const listByFeed = (feedId, limit) => col().find({ feedId }).sort({ product_name: 1 }).limit(limit).toArray();
const countByFeed = (feedId) => col().countDocuments({ feedId });

async function deleteByFeed(feedId) {
    const res = await col().deleteMany({ feedId });
    return res.deletedCount || 0;
}

/** Only rows of these feeds; null means every feed. */
const inFeeds = (visible) => (visible ? { feedId: { $in: visible } } : {});

/** Products of the given feeds plus any product already in the category set, in name order, as far as they are visible. */
function listForOverview(exportId, feedIds, visible = null) {
    return col().find(
        { active: { $ne: false }, ...inFeeds(visible), $or: [...(feedIds.length ? [{ feedId: { $in: feedIds } }] : []), { 'ai_categories.exportId': exportId }] },
        { projection: { ...OVERVIEW_FIELDS, feedId: 1, vendor: 1 } }
    ).sort({ product_name: 1 }).toArray();
}

const findFirstNamed = (feedId) => col().findOne({ ...NAMED, feedId }, { sort: { product_name: 1 } });
const listByCodes = (ownerSub, feedIds, codes) => col().find({ feedId: { $in: feedIds }, ownerSub, code: { $in: codes } }, { projection: FACT_FIELDS }).toArray();

/**
 * Products without a current category in the set: none at all, or one made from other content than
 * the product has now. A category somebody set by hand is always current.
 */
function listNeedingAiCategory(feedId, exportId) {
    return col().find({ feedId, $expr: { $not: { $in: [true, { $map: {
        input: { $ifNull: ['$ai_categories', []] }, as: 'c',
        in: { $and: [{ $eq: ['$$c.exportId', exportId] }, { $or: [{ $eq: ['$$c.manual', true] }, { $eq: ['$$c.contentHash', '$contentHash'] }] }] }
    } }] } } }).toArray();
}

/** Replaces the category of each product (by `code`) in the entry's category set. */
async function replaceAiCategories(feedId, entries) {
    if (!entries.length) return;
    await col().bulkWrite(entries.flatMap(({ code, category }) => {
        const filter = { feedId, code };
        return [
            { updateOne: { filter, update: { $pull: { ai_categories: { exportId: category.exportId } } } } },
            { updateOne: { filter, update: { $push: { ai_categories: category } } } }
        ];
    }), { ordered: true });
}

module.exports = {
    upsertMany, zeroStockMissingFromRun, delistMissingFromRun, listPublished, listByFeed, countByFeed, deleteByFeed,
    listForOverview, findFirstNamed, listByCodes, listNeedingAiCategory, replaceAiCategories,
    replaceAiCategory: (id, exportId, category, visible = null) => replaceAiCategory(col(), oid(id), exportId, category, inFeeds(visible)),
    clearAiCategories: (exportId, visible = null) => clearAiCategories(col(), exportId, inFeeds(visible))
};
