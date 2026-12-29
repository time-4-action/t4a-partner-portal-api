/** The Time 4 Action catalogue (`products`), refreshed from PNV and keyed by `code`. */
const { collection, oid } = require('./database');
const { replaceAiCategory, clearAiCategories, OVERVIEW_FIELDS, FACT_FIELDS, NAMED } = require('./productQueries');

const col = () => collection('products');
/** `active` was not always written, so "not switched off" and "active" are different questions. */
const PUBLISHED = { active: { $ne: false }, published: true };

const listAll = () => col().find({}).toArray();
const listPublished = () => col().find(PUBLISHED).toArray();
const listActive = () => col().find({ active: true }).toArray();
const listNotSwitchedOff = () => col().find({ active: { $ne: false } }).toArray();

/** A product by its own or a variant's code or token. */
function findByIdentifier(identifier, { publishedOnly = false } = {}) {
    return col().findOne({
        ...(publishedOnly ? PUBLISHED : {}),
        $or: [{ code: identifier }, { token: identifier }, { 'child_products.code': identifier }, { 'child_products.token': identifier }]
    });
}

/** The product whose own code or EAN is exactly `query`. */
function findByCodeOrEan(query, { publishedOnly }) {
    return col().findOne({ ...(publishedOnly ? PUBLISHED : {}), $or: [{ code: query }, { ean_code: query }] });
}

/** The product with a variant whose code or EAN is exactly `query`. */
function findByVariantCodeOrEan(query, { publishedOnly }) {
    return col().findOne({ ...(publishedOnly ? PUBLISHED : {}), $or: [{ 'child_products.code': query }, { 'child_products.ean_code': query }] });
}

/**
 * Products where `query` is part of a code or EAN, or every word of it is part of a name — on the
 * product or on its variants, where each word may sit in a different variant. Ignores case.
 */
function search(query, words, { publishedOnly }) {
    const contains = (s) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const code = contains(query);
    return col().find({
        ...(publishedOnly ? PUBLISHED : {}),
        $or: [
            { code }, { ean_code: code },
            { $and: words.map((w) => ({ product_name: contains(w) })) },
            { 'child_products.code': code }, { 'child_products.ean_code': code },
            { $and: words.map((w) => ({ 'child_products.product_name': contains(w) })) }
        ]
    }).toArray();
}

/** Name order, for the category overview. */
const listForOverview = () => col().find({ active: { $ne: false } }, { projection: OVERVIEW_FIELDS }).sort({ product_name: 1 }).toArray();

/** The first product by name, for previews. */
const findFirstNamed = () => col().findOne(NAMED, { sort: { product_name: 1 } });

const listByCodes = (codes) => col().find({ code: { $in: codes } }, { projection: FACT_FIELDS }).toArray();

/** @returns {Promise<Array<Object>|null>} the categories of the first product with this code */
async function findAiCategories(code) {
    const product = await col().findOne({ code }, { projection: { ai_categories: 1 } });
    return product?.ai_categories ?? null;
}

const listWithoutAiCategory = (exportId) => col().find({ 'ai_categories.exportId': { $ne: exportId } }).toArray();

/** Adds categories unless the product already has exactly that entry. */
async function addAiCategories(entries) {
    if (!entries.length) return;
    await col().bulkWrite(entries.map(({ code, category }) => ({
        updateOne: { filter: { code }, update: { $addToSet: { ai_categories: category } } }
    })));
}

/** Every pricelist name in the active catalogue with one VAT rate and its latest start, newest first. */
function listPricelists() {
    return col().aggregate([
        { $match: { active: true } },
        { $project: { pls: { $concatArrays: [
            { $ifNull: ['$pricelist', []] },
            { $reduce: { input: { $ifNull: ['$child_products', []] }, initialValue: [], in: { $concatArrays: ['$$value', { $ifNull: ['$$this.pricelist', []] }] } } }
        ] } } },
        { $unwind: '$pls' },
        { $match: { 'pls.name': { $ne: null } } },
        { $group: { _id: '$pls.name', vat: { $first: '$pls.vat' }, valid_from: { $max: '$pls.valid_from' } } },
        { $project: { _id: 0, name: '$_id', vat: { $ifNull: ['$vat', 0] }, valid_from: 1 } },
        { $sort: { valid_from: -1 } }
    ]).toArray();
}

/** Switches off every product missing from the given codes. @returns {Promise<number>} */
async function deactivateMissing(codes) {
    const res = await col().updateMany({ code: { $nin: codes }, active: { $ne: false } }, { $set: { active: false, updatedAt: new Date() } });
    return res.modifiedCount;
}

/** Writes the given fields by `code`; other stored fields stay. @returns {Promise<{created:number, updated:number}>} */
async function upsertByCode(docs) {
    if (!docs.length) return { created: 0, updated: 0 };
    const res = await col().bulkWrite(docs.map((doc) => ({
        updateOne: {
            filter: { code: doc.code },
            update: { $set: { ...doc, active: true, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
            upsert: true
        }
    })));
    return { created: res.upsertedCount, updated: res.modifiedCount };
}

module.exports = {
    listAll, listPublished, listActive, listNotSwitchedOff, findByIdentifier, findByCodeOrEan, findByVariantCodeOrEan, search,
    listForOverview, findFirstNamed, listByCodes, findAiCategories, listWithoutAiCategory, addAiCategories, listPricelists,
    deactivateMissing, upsertByCode,
    replaceAiCategory: (id, exportId, category) => replaceAiCategory(col(), oid(id), exportId, category),
    clearAiCategories: (exportId) => clearAiCategories(col(), exportId)
};
