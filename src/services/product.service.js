const { products, externalProducts } = require('../repositories');
const { isValidId } = require('../utils/ids');

/**
 * Fetches all products from the database.
 * @param {Object} [options]
 * @param {boolean} [options.publishedOnly=false] - When true, only published &
 *   active parents are returned, and each parent's `child_products` is narrowed
 *   to its published variants (mirrors `applyFilters` in customExport.service.js,
 *   which always enforces published-only so unannounced products never leak).
 * @returns {Promise<Array<Object>>} A promise that resolves with an array of product documents.
 */
const getAllProducts = async ({ publishedOnly = false } = {}) => {
    try {
        if (!publishedOnly) return await products.listAll();
        // Drop unpublished variants so a published parent never exposes them.
        return (await products.listPublished()).map(p => ({
            ...p,
            child_products: (p.child_products || []).filter(v => v.published),
        }));
    } catch (error) {
        console.error('Error fetching products from database:', error);
        throw new Error('Product data is not available.');
    }
};

/**
 * Fetches a single product from the database by its code or token.
 * This function searches for the identifier in the main product's `code` and `token` fields,
 * as well as in the `code` and `token` fields of any child products.
 * @param {string} identifier - The code or token of the product to find.
 * @param {Object} [options]
 * @param {boolean} [options.publishedOnly=false] - When true, only a published &
 *   active parent is returned, and its `child_products` is narrowed to published
 *   variants (mirrors `getAllProducts` so the detail view never exposes an
 *   unpublished parent or unpublished sub-variants).
 * @returns {Promise<Object|null>} A promise that resolves with the product document or null if not found.
 */
const getProductByIdentifier = async (identifier, { publishedOnly = false } = {}) => {
    try {
        const product = await products.findByIdentifier(identifier, { publishedOnly });
        if (!product || !publishedOnly) return product;
        // Drop unpublished variants so a published parent never exposes them.
        return {
            ...product,
            child_products: (product.child_products || []).filter(v => v.published),
        };
    } catch (error) {
        console.error(`Error fetching product with identifier ${identifier} from database:`, error);
        throw new Error(`An error occurred while fetching product with identifier ${identifier}.`);
    }
};
/**
 * Generates a TSV string from the products data.
 * @param {string} exportId - The export identifier to get the category for (e.g., 'tris').
 * @returns {Promise<string>} A promise that resolves with the TSV content.
 */
const generateProductsTsv = async (exportId) => {
    if (!exportId) {
        throw new Error('exportId is required to generate the TSV.');
    }
    const rows = await getAllProducts();
    const header = 'Naziv\tKategorija\n';
    const tsvRows = rows.map(p => {
        // Find the category that matches the requested exportId
        const categoryInfo = p.ai_categories?.find(cat => cat.exportId === exportId);
        const categoryName = categoryInfo ? categoryInfo.categoryName : '';
        return `${p.product_name}\t${categoryName}`;
    });
    return header + tsvRows.join('\n');
};

/**
 * The feeds whose products a person may see and categorize: `null` = all of them (staff), else the
 * ids of their own feeds.
 * @param {{ sub?: string, staff?: boolean }} viewer
 */
const visibleFeedIds = async ({ sub, staff } = {}) => {
    if (staff) return null;
    if (!sub) return [];
    const { listSourcesForUser } = require('./external/ownSource.service');
    return (await listSourcesForUser(sub)).map((f) => f.feedId);
};

/**
 * Products governed by a category set, for the Categories page review table. This spans BOTH
 * catalogues: Patrik's shared `products` and the `external_products` rows of every Own Source
 * feed that has AI categorization switched ON for this set (plus any feed row still carrying a
 * category for it, so a feed you just switched off stays reviewable until its categories are
 * cleared). Switching a feed on in its settings is what makes its products appear here.
 *
 * Each row carries `sourceType`/`sourceName` so the UI can label where a product came from.
 * Feed products are listed for the owner of the feed and for staff only.
 */
const getProductsWithAiCategoriesForExport = async (exportId, viewer) => {
    const { listFeedIdsForAiExport } = require('./external/ownSource.service');
    const [feedIds, visible] = await Promise.all([listFeedIdsForAiExport(exportId), visibleFeedIds(viewer)]);

    const [catalogue, externals] = await Promise.all([
        products.listForOverview(),
        externalProducts.listForOverview(exportId, feedIds, visible)
    ]);

    const shape = (p, sourceType, sourceName) => ({
        _id: p._id,
        code: p.code,
        token: p.token,
        product_name: p.product_name,
        sourceType,
        sourceName,
        aiCategory: p.ai_categories?.find(c => c.exportId === exportId) ?? null,
    });

    return [
        ...catalogue.map(p => shape(p, 'patrik', 'Patrik')),
        ...externals.map(p => shape(p, 'own_source', p.vendor || p.feedId)),
    ];
};

/** A product of a feed the viewer may not see counts as not found. */
const setProductAiCategory = async (productId, exportId, categoryId, categoryName, viewer) => {
    if (!isValidId(productId)) return null;
    // `manual: true` marks the partner's own choice — the feed categorizer treats such an
    // entry as final and never re-categorizes over it, even when the supplier's content changes.
    const category = { exportId, categoryId, categoryName, manual: true, at: new Date() };
    // An id belongs to one or the other, so the page need not say where a row came from.
    return await products.replaceAiCategory(productId, exportId, category)
        || externalProducts.replaceAiCategory(productId, exportId, category, await visibleFeedIds(viewer));
};

const removeProductAiCategory = async (productId, exportId, viewer) => {
    if (!isValidId(productId)) return null;
    return await products.replaceAiCategory(productId, exportId, null)
        || externalProducts.replaceAiCategory(productId, exportId, null, await visibleFeedIds(viewer));
};

/** Clears a set's categories from the shared catalogue and from the feeds the viewer may see. */
const clearAllAiCategoriesForExport = async (exportId, viewer) => {
    const visible = await visibleFeedIds(viewer);
    const [catalogue, external] = await Promise.all([
        products.clearAiCategories(exportId),
        externalProducts.clearAiCategories(exportId, visible)
    ]);
    return catalogue + external;
};

const _resolveCategory = (parent, exportId) => {
    if (!exportId) return undefined;
    const match = (parent.ai_categories || []).find((c) => c.exportId === exportId);
    return match ? match.categoryName : null;
};

const _formatParent = (p, category) => ({
    code: p.code,
    ean_code: p.ean_code || '',
    product_name: p.product_name,
    image: (p.images && p.images[0]) || null,
    ...(category !== undefined && { category }),
});

const _formatChild = (c, category) => ({
    code: c.code,
    ean_code: c.ean_code || '',
    product_name: c.product_name,
    image: (c.images && c.images[0]) || null,
    ...(category !== undefined && { category }),
});

/** Enough for a full product name or any code; the work grows with every word. */
const SEARCH_MAX_LENGTH = 200;
const SEARCH_MAX_WORDS = 10;

/** The different words of a search text. */
const searchWords = (query) => [...new Set(query.trim().split(/\s+/))];

const isSearchTooLong = (query) => query.length > SEARCH_MAX_LENGTH || searchWords(query).length > SEARCH_MAX_WORDS;

const _allWordsMatch = (text, wordRegs) => wordRegs.every((r) => r.test(text || ''));

/**
 * @param {string} query
 * @param {string|null} [exportId]
 * @param {Object} [options]
 * @param {boolean} [options.includeUnpublished=false] - When true (trusted
 *   x-api-key callers), search the full catalogue including unpublished /
 *   inactive parents and variants. Default keeps the public published-only view.
 */
const searchProducts = async (query, exportId = null, { includeUnpublished = false } = {}) => {
    const scope = { publishedOnly: !includeUnpublished };
    // Trusted callers see every variant; public callers only published ones.
    const childVisible = (c) => includeUnpublished || c.published;

    // Exact code/EAN match → single result
    const exactParent = await products.findByCodeOrEan(query, scope);
    if (exactParent) return [_formatParent(exactParent, _resolveCategory(exactParent, exportId))];

    const exactChildParent = await products.findByVariantCodeOrEan(query, scope);
    if (exactChildParent) {
        const child = exactChildParent.child_products.find(
            (c) => (c.code === query || c.ean_code === query) && childVisible(c),
        );
        if (child) return [_formatChild(child, _resolveCategory(exactChildParent, exportId))];
    }

    // Text search on name/code/ean only (no descriptions — they cause false positives)
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const words = searchWords(query);
    const wordRegs = words.map((w) => new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    const codeRegex = new RegExp(escaped, 'i');

    const parents = await products.search(query, words, scope);
    const results = [];

    for (const parent of parents) {
        const category = _resolveCategory(parent, exportId);
        const visibleChildren = (parent.child_products || []).filter(childVisible);

        if (visibleChildren.length === 0) {
            results.push(_formatParent(parent, category));
            continue;
        }

        const parentCodeMatch = codeRegex.test(parent.code) || codeRegex.test(parent.ean_code || '');
        const parentNameMatch = _allWordsMatch(parent.product_name, wordRegs);

        if (parentCodeMatch || parentNameMatch) {
            // Parent matched by code/name — return all visible children as variants
            for (const child of visibleChildren) {
                results.push(_formatChild(child, category));
            }
        } else {
            // Only specific children matched — return just those (visible only)
            for (const child of visibleChildren) {
                if (
                    codeRegex.test(child.code || '') ||
                    codeRegex.test(child.ean_code || '') ||
                    _allWordsMatch(child.product_name, wordRegs)
                ) {
                    results.push(_formatChild(child, category));
                }
            }
        }
    }

    return results;
};

module.exports = {
    visibleFeedIds,
    getAllProducts,
    getProductByIdentifier,
    generateProductsTsv,
    getProductsWithAiCategoriesForExport,
    setProductAiCategory,
    removeProductAiCategory,
    clearAllAiCategoriesForExport,
    searchProducts,
    isSearchTooLong,
    SEARCH_MAX_LENGTH,
    SEARCH_MAX_WORDS,
};
