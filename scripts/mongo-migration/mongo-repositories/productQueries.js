/** What the catalogue and the feed products have in common. */
const OVERVIEW_FIELDS = { code: 1, token: 1, product_name: 1, ai_categories: 1 };
const FACT_FIELDS = { code: 1, product_name: 1, vendor: 1, categories: 1, tags: 1, detailed_description: 1, ai_categories: 1 };
const NAMED = { active: { $ne: false }, product_name: { $nin: [null, ''] } };

/**
 * Replaces the product's category in one category set; `category` null only removes it.
 * @returns {Promise<Object|null>} `_id`, `code` and `ai_categories`, or null when there is no such product
 */
async function replaceAiCategory(col, _id, exportId, category, where = {}) {
    const result = { returnDocument: 'after', projection: { _id: 1, code: 1, ai_categories: 1 } };
    const removed = await col.findOneAndUpdate({ _id, ...where }, { $pull: { ai_categories: { exportId } } }, result);
    if (!removed || !category) return removed;
    return col.findOneAndUpdate({ _id }, { $push: { ai_categories: category } }, result);
}

/** Removes one category set from every product. @returns {Promise<number>} products changed */
async function clearAiCategories(col, exportId, where = {}) {
    const res = await col.updateMany({ ...where, 'ai_categories.exportId': exportId }, { $pull: { ai_categories: { exportId } } });
    return res.modifiedCount || 0;
}

module.exports = { OVERVIEW_FIELDS, FACT_FIELDS, NAMED, replaceAiCategory, clearAiCategories };
