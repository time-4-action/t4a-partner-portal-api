const { externalProducts } = require('../../repositories');

/**
 * Ingested feed products (design §4.2),
 * stored in the INTERNAL `products` shape so the Shopify push reuses everything (buildScope /
 * resolvePushPrice / resolveTagsArray). Physically isolated from Patrik's `products`, so the
 * PNV prune can never touch a feed and dropping a brand is one delete.
 *
 * The mapping feed→internal lives in the importer; this module only persists, sweeps and reads.
 */

/** Upserts each mapped product by `{ feedId, externalId }`, stamping the current importRunId. */
async function bulkUpsert(feedId, ownerSub, importRunId, docs) {
    return externalProducts.upsertMany(feedId, ownerSub, importRunId, docs);
}

/**
 * Applies the feed's removal policy to rows absent from THIS import (importRunId !== current).
 * Returns the number of rows affected (the "removed" count).
 *   - delist     → publish/active off (the next push unpublishes the listing)
 *   - zero_stock → keep listed, set parent + variant stock to 0
 *   - keep       → leave the last-known row untouched
 */
async function sweep(feedId, importRunId, removalPolicy = 'delist') {
    if (removalPolicy === 'keep') return 0;
    if (removalPolicy === 'zero_stock') return externalProducts.zeroStockMissingFromRun(feedId, importRunId);
    return externalProducts.delistMissingFromRun(feedId, importRunId);
}

/**
 * Returns the published+active rows for a feed in the internal product shape — the input to
 * {@link buildExternalScope}. Variants are NOT narrowed here (the push's item loop handles
 * per-variant publish), but a delisted parent (active:false) is excluded.
 */
async function readPublished(feedId) {
    return externalProducts.listPublished(feedId);
}

/** Count of all rows for a feed (used by the wipe-guard ratio check). */
async function countByFeed(feedId) {
    return externalProducts.countByFeed(feedId);
}

/**
 * Returns every imported row for a feed in the internal product shape, for the preview drawer.
 * Unlike {@link readPublished} this includes delisted/zero-stock rows so the user sees the full
 * imported catalogue (each row's own `published`/`active` + variant flags say what gets pushed).
 * Capped to keep the response bounded; sorted by name for a stable preview order.
 */
async function listByFeed(feedId, limit = 1000) {
    return externalProducts.listByFeed(feedId, limit);
}

/** Removes every product for a feed (called when the feed is deleted). */
async function deleteByFeed(feedId) {
    return externalProducts.deleteByFeed(feedId);
}

module.exports = {
    bulkUpsert,
    sweep,
    readPublished,
    listByFeed,
    countByFeed,
    deleteByFeed
};
