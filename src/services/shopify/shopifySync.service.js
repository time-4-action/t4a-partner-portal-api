const crypto = require('crypto');
const repositories = require('../../repositories');
const { getValidAccessToken } = require('./shopifyToken.service');
const connectionService = require('./shopifyConnection.service');
const titlePattern = require('./titlePattern');
const { getExportConfigById, applyFilters, getPriceFromPriority, resolveTagsArray } = require('../customExport.service');
const { matchVariants } = require('./shopifyMatch.service');
const productMap = require('./shopifyProductMap.service');
const syncJobs = require('./shopifySyncJobs.service');
const queue = require('./shopifyQueue.service');
const { graphqlRequest, publishToPublications, unpublishFromPublications, listPublications, listLocations, findExistingIds } = require('./shopifyGraphql.service');
const externalProducts = require('../external/externalProducts.service');
const ownSource = require('../external/ownSource.service');
const { assertSourcesAllowed } = require('../sourceAccess.service');
const { ensureFeedCategorized } = require('../ai/categoryIdentification.service');
const { normalizePriceFactor, toMoneyString } = require('./priceFactor.util');
const { normalizePriceRounding, applyPriceRounding } = require('./priceRounding.util');
const {
    normalizeCompareAtPricelist, normalizePriceFields, normalizeExistingSalePolicy,
    wantedFields, applySalePolicy, priceHashInput
} = require('./comparePrice.util');

/**
 * Stock-only sync engine — Phase A (design §8, plan Phase A).
 *
 * The safest, highest-value slice: it pushes **inventory quantities only** to the partner's
 * store and never touches product content, so it can't damage a listing and sidesteps the
 * price/VAT questions entirely. A wrong stock number self-heals on the next run.
 *
 * Pipeline per run:
 *   1. Load the connection (+ decrypted token) and its chosen export config.
 *   2. Build the in-scope inventory items — the SAME published-only narrowing + filters the
 *      exports use ({@link applyFilters}), one item per sellable SKU.
 *   3. Match unmapped SKUs against the store (SKU → barcode); the map is authoritative once
 *      written, so already-mapped SKUs skip the lookup.
 *   4. Push `inventorySetQuantities` to the connection's location, batched + throttle-aware.
 *   5. Record per-SKU map state, an unmatched "needs attention" list, and run counts.
 *
 * Runs are serialized per shop ({@link module:shopifyQueue.service}) so two never race.
 */

const PORTAL_APP_NS = 'gid://t4a-partner-portal';

/** Shopify caps `inventorySetQuantities` at 250 quantities; stay well under for safety. */
const QUANTITIES_PER_CALL = 100;

const INVENTORY_SET_MUTATION = `mutation InventorySet($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
  inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
    inventoryAdjustmentGroup { id }
    userErrors { code field message }
  }
}`;

// Activates an inventory item at a location AND sets its available quantity. Needed because
// `inventorySetQuantities` silently no-ops for an item that isn't yet stocked at the target
// location (returns no error but creates no inventory level) — which broke syncing to a newly
// chosen location. `@idempotent` is required on 2026-04 inventory mutations.
const INVENTORY_ACTIVATE_MUTATION = `mutation InventoryActivate($inventoryItemId: ID!, $locationId: ID!, $available: Int, $idempotencyKey: String!) {
  inventoryActivate(inventoryItemId: $inventoryItemId, locationId: $locationId, available: $available) @idempotent(key: $idempotencyKey) {
    inventoryLevel { id }
    userErrors { field message }
  }
}`;

// Multi-location fulfilment. Shopify only lets a location fulfil a variant whose inventory item
// is ACTIVE there — an item stocked at one location alone makes every order routed elsewhere show
// "Location doesn't fulfill this variant", and the merchant can't pick that location at all. So
// after the stock push we activate each item at EVERY active location (quantity 0 there; the
// source's own location keeps the real number). Activating a location the item already stocks is
// a userError that rejects the whole call, so the current levels are read first and only the
// missing locations are toggled.
// `first` is sized to the shop's own location count rather than a fixed 50: the query's calculated
// cost is ~(2 × first) per item, so a static 50 × a 50-item batch would blow Shopify's 1000-point
// per-query ceiling. Built per run instead, with the batch size derived from it (see `levelsPlan`).
const inventoryItemLocationsQuery = (first) => `query InventoryItemLocations($ids: [ID!]!) {
  nodes(ids: $ids) { ... on InventoryItem { id inventoryLevels(first: ${first}) { nodes { location { id } } } } }
}`;

const INVENTORY_BULK_ACTIVATE_MUTATION = `mutation InventoryBulkToggleActivation($inventoryItemId: ID!, $inventoryItemUpdates: [InventoryBulkToggleActivationInput!]!) {
  inventoryBulkToggleActivation(inventoryItemId: $inventoryItemId, inventoryItemUpdates: $inventoryItemUpdates) {
    inventoryLevels { id }
    userErrors { field message code }
  }
}`;

/**
 * Sizes the levels lookup for a shop with `locationCount` locations: how many levels to ask for
 * per item, and how many items fit in one `nodes` call while staying under Shopify's query-cost
 * ceiling. A small headroom on `first` means a location added mid-run is still seen.
 *
 * `locationCount` must be the shop's TOTAL location count, not just the ones we activate at — an
 * item can already be stocked at a location we skip (a 3PL), and a truncated level list would make
 * a stocked location look un-stocked.
 */
function levelsPlan(locationCount) {
    const first = Math.min(250, locationCount + 5);
    return { first, itemsPerQuery: Math.max(1, Math.floor(400 / (first * 2 + 3))) };
}

/**
 * Cap on how many items one run spreads across locations. Only bites on the FIRST run after this
 * was introduced (every existing item needs one mutation); anything left over is picked up by the
 * next run, and newly-created items are spread first so a fresh listing is never the one deferred.
 */
const MAX_SPREAD_PER_RUN = 1000;

// Phase C — content/price push (only in `portal_authoritative` ownership).
const VARIANTS_PRICE_MUTATION = `mutation VariantsPrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId: $productId, variants: $variants) {
    productVariants { id }
    userErrors { field message }
  }
}`;

const PRODUCT_UPDATE_MUTATION = `mutation ProductUpdate($product: ProductUpdateInput!) {
  productUpdate(product: $product) {
    product { id }
    userErrors { field message }
  }
}`;

// Authoritative content drift check — pulls the CURRENT title/description/tags straight from the
// store so a merchant's manual edit can be detected and overwritten. Batched via `nodes`.
const PRODUCT_CONTENT_QUERY = `query ProductContent($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Product { id title descriptionHtml tags } }
}`;

// Authoritative price drift check — current Shopify variant price + compare-at, to catch a
// merchant editing a price in-store (and to see a merchant-made sale, for the existing-sale
// policy). Batched via `nodes`.
const VARIANT_PRICE_QUERY = `query VariantPrices($ids: [ID!]!) {
  nodes(ids: $ids) { ... on ProductVariant { id price compareAtPrice } }
}`;

// Authoritative publication drift check — which channels each product is CURRENTLY published on,
// so a merchant publishing/unpublishing in-store is brought back to the managed selection.
const PRODUCT_PUBLICATIONS_QUERY = `query ProductPublications($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Product { id resourcePublications(first: 50) { nodes { isPublished publication { id } } } } }
}`;

// What tells a listing the portal made from one the merchant made with the same SKU.
const PRODUCT_MARKS_QUERY = `query ProductMarks($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Product { id title vendor createdAt tags variantsCount { count } variants(first: 100) { nodes { sku } } } }
}`;

// Phase C addendum — variant option NAME reconcile. Reads the current Option1 of matched
// products in bulk, then renames mismatches to the configured name via productOptionUpdate.
const PRODUCT_OPTIONS_QUERY = `query ProductOptions($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Product { id options { id name position } } }
}`;

const PRODUCT_OPTION_UPDATE_MUTATION = `mutation ProductOptionUpdate($productId: ID!, $option: OptionUpdateInput!) {
  productOptionUpdate(productId: $productId, option: $option) {
    product { id }
    userErrors { field message }
  }
}`;

// Phase C addendum — variant option VALUE repair. Same read shape as above plus each option's
// values, so a value left as a bare SKU by an older sync can be renamed to a real label.
const PRODUCT_OPTION_VALUES_QUERY = `query ProductOptionValues($ids: [ID!]!) {
  nodes(ids: $ids) { ... on Product { id options { id name position optionValues { id name } } } }
}`;

// Renames option VALUES in place. `variantStrategy: LEAVE_AS_IS` keeps every variant attached to
// the value it already uses — only the label changes, no variant is created or dropped.
const PRODUCT_OPTION_VALUES_UPDATE_MUTATION = `mutation ProductOptionValuesUpdate($productId: ID!, $option: OptionUpdateInput!, $optionValuesToUpdate: [OptionValueUpdateInput!]) {
  productOptionUpdate(productId: $productId, option: $option, optionValuesToUpdate: $optionValuesToUpdate, variantStrategy: LEAVE_AS_IS) {
    product { id }
    userErrors { field message }
  }
}`;

// Phase B — product create (creates listings for unmatched products when syncNewProducts is on).
const PRODUCT_CREATE_MUTATION = `mutation ProductCreate($product: ProductCreateInput!) {
  productCreate(product: $product) {
    product { id handle }
    userErrors { field message }
  }
}`;

const VARIANTS_BULK_CREATE_MUTATION = `mutation VariantsBulkCreate($productId: ID!, $variants: [ProductVariantsBulkInput!]!, $strategy: ProductVariantsBulkCreateStrategy) {
  productVariantsBulkCreate(productId: $productId, variants: $variants, strategy: $strategy) {
    productVariants { id sku inventoryItem { id } }
    userErrors { field message }
  }
}`;

// Declarative create with media linked to variants (productCreate + bulkCreate can't attach a
// variant image at create — media is async/non-ready). productSet sets the whole product —
// gallery, variants, per-variant image, price, barcode, sku, inventory — in one synchronous call.
const PRODUCT_SET_MUTATION = `mutation ProductSet($input: ProductSetInput!, $synchronous: Boolean!) {
  productSet(synchronous: $synchronous, input: $input) {
    product { id variants(first: 100) { nodes { id sku inventoryItem { id } } } }
    userErrors { field message }
  }
}`;

// Phase D — image sync. productCreateMedia is deprecated on 2026-04; the supported path is
// productUpdate with a `media` arg (adds media, processed asynchronously by Shopify).
// The query also pulls media `status` (a FAILED node must not count as "present") and each
// variant's linked media — deleting a product image in Shopify silently drops its variant
// link too, so the reconcile has to restore both.
const PRODUCT_MEDIA_QUERY = `query ProductMedia($id: ID!) { product(id: $id) {
  media(first: 100) { nodes { id alt status } }
  variants(first: 100) { nodes { id sku media(first: 10) { nodes { id alt } } } }
} }`;

const PRODUCT_UPDATE_MEDIA_MUTATION = `mutation ProductUpdateMedia($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
  productUpdate(product: $product, media: $media) {
    product { id }
    userErrors { field message }
  }
}`;

// Variant images: links existing product media to a variant / removes a stale link. The media
// must be READY — freshly-added media is processed asynchronously, so the caller polls first.
const VARIANT_APPEND_MEDIA_MUTATION = `mutation VariantAppendMedia($productId: ID!, $variantMedia: [ProductVariantAppendMediaInput!]!) {
  productVariantAppendMedia(productId: $productId, variantMedia: $variantMedia) {
    productVariants { id }
    userErrors { field message }
  }
}`;

const VARIANT_DETACH_MEDIA_MUTATION = `mutation VariantDetachMedia($productId: ID!, $variantMedia: [ProductVariantDetachMediaInput!]!) {
  productVariantDetachMedia(productId: $productId, variantMedia: $variantMedia) {
    productVariants { id }
    userErrors { field message }
  }
}`;

// Restores the gallery order (zero-based positions; evaluated in order). Async job Shopify-side.
const PRODUCT_REORDER_MEDIA_MUTATION = `mutation ProductReorderMedia($id: ID!, $moves: [MoveInput!]!) {
  productReorderMedia(id: $id, moves: $moves) {
    job { id }
    mediaUserErrors { field message }
  }
}`;

// Removes media stuck in FAILED (source URL not downloadable etc.) — a failed node still
// carries our alt, so left in place it would mask the image as "present" forever.
// (productDeleteMedia is deprecated in favour of fileDelete, but that needs the write_files
// scope the app doesn't request; this form still validates on 2026-04.)
const PRODUCT_DELETE_MEDIA_MUTATION = `mutation ProductDeleteMedia($productId: ID!, $mediaIds: [ID!]!) {
  productDeleteMedia(productId: $productId, mediaIds: $mediaIds) {
    deletedMediaIds
    mediaUserErrors { field message }
  }
}`;

const sha1 = (s) => crypto.createHash('sha1').update(String(s)).digest('hex');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const chunk = (arr, size) => {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
};

/**
 * True when a push error means the Shopify target no longer exists (the merchant deleted the
 * product/variant) — as opposed to a transient/validation failure. Such SKUs are stale in our
 * map: we drop them so the next sync re-matches, rather than retrying a dead id forever.
 */
const isStaleError = (msg) => /could not be found|does not exist|doesn'?t exist|not found|no longer exists|was deleted|been deleted|couldn'?t be stocked|could not be stocked/i.test(msg || '');

/** Brand written to Shopify's `vendor`: own-source products carry their own, Patrik products have none. */
const DEFAULT_VENDOR = 'Patrik International';
const productVendor = (product) => (product && product.vendor) || DEFAULT_VENDOR;

/**
 * Prepends a source's title prefix to a product title (design: per-source branding, e.g. a
 * windsurf feed listed as "WINDSURF - Naish Foil").
 *
 * The prefix is a pattern (`titlePattern.js`, the Hub's name-pattern syntax): "{vendor} -" gives
 * "Dakine - …" and "Unifiber - …" from one Unifiber feed, "{category|upper} -" gives
 * "WINDSURF - …" from the store's AI category. A pattern whose tokens all come out empty adds
 * nothing, so a product without a category is not left with a stray "-".
 *
 * Already-prefixed titles are left alone, so a re-push can never stack the prefix twice; for a
 * pattern that is also a title that already opens with what the prefix names ("Dakine Harness"
 * under "{vendor} -" does not become "Dakine - Dakine Harness").
 *
 * Only the SHOPIFY title is affected — SKU, barcode and handle-matching are untouched, so
 * turning a prefix on/off never re-identifies a product.
 */
function applyTitlePrefix(title, prefix, product = {}, exportConfig = null) {
    const raw = typeof prefix === 'string' ? prefix.trim() : '';
    const t = title || '';
    if (!raw) return t;
    const facts = titlePattern.titleFacts(product, {
        vendor: productVendor(product),
        categoryExportId: exportConfig?.filters?.aiExportId || null
    });
    const p = titlePattern.renderTitlePrefix(raw, facts);
    if (!p) return t;
    const lower = t.toLowerCase();
    if (lower.startsWith(p.toLowerCase())) return t;
    if (titlePattern.usesTokens(raw)) {
        const core = p.replace(/[\s\-–—/|,;:·]+$/, '').toLowerCase();
        if (core && lower.startsWith(core)) return t;
    }
    return `${p} ${t}`.trim();
}

/**
 * Review before publish (docs/sources-api.md § Review before publish). A source with
 * `reviewNewProducts` on creates each NEW product as a DRAFT carrying these two tags; a person
 * approves it in the client (Recharge Hub), which sets it ACTIVE and removes `REVIEW_TAG`. The
 * tags are the whole contract, so the portal must never strip them when it maintains tags.
 */
const REVIEW_TAG = 'awaiting-review';
const SOURCE_TAG_PREFIX = 'portal-source:';

/** A tag the portal keeps on a product whatever its tag sync says (the review contract's). */
function isReservedTag(tag) {
    const t = String(tag || '').trim();
    return t === REVIEW_TAG || t.startsWith(SOURCE_TAG_PREFIX);
}

/** The review tags a product created under review is born with. */
function reviewTags(scopeId) {
    return scopeId ? [REVIEW_TAG, `${SOURCE_TAG_PREFIX}${scopeId}`] : [REVIEW_TAG];
}

/**
 * The provenance tag every product a source creates is born with, held for review or not: it is
 * how a client tells which source a new product came from (Recharge Hub's AI categorization per
 * source reads it off products/create).
 */
function sourceTags(scopeId) {
    return scopeId ? [`${SOURCE_TAG_PREFIX}${scopeId}`] : [];
}

/**
 * Resolves the connection's export config into the in-scope catalogue: the published-only,
 * filtered products ({@link applyFilters}) AND the flat list of sellable inventory items
 * derived from them (one per variant, or the parent for no-variant products — design §3.4;
 * SKU-less / duplicate SKUs dropped).
 *
 * Returns both so the stock path (items) and the Phase C content/price path (products) share
 * one DB read and one filter pass.
 *
 * @returns {Promise<{ products: Object[], items: Array<{ parentCode:string,
 *   variantCode:string|null, sku:string, barcode:string|null, quantity:number }> }>}
 */
async function buildScope(config) {
    // "not switched off" (not "active") so the base set matches the export
    // preview / CSV path (product.service.js getAllProducts), which includes products
    // whose `active` flag was never explicitly set. Using "active" silently
    // dropped those from the sync while the preview still showed them.
    const products = await repositories.products.listNotSwitchedOff();
    const filtered = applyFilters(products, config.filters || {}, config.pricelistPriority || []);
    return { products: filtered, items: itemsFromProducts(filtered) };
}

/**
 * Flattens a list of products (internal shape) into the sellable inventory items the push
 * operates on: one row per published variant SKU (or the parent for a no-variant product),
 * SKU-less / duplicate SKUs dropped. Shared by {@link buildScope} (Patrik) and
 * {@link buildExternalScope} (Own Source feeds) so both produce the identical contract.
 */
function itemsFromProducts(products) {
    const items = [];
    const seen = new Set();
    for (const product of products) {
        const variants = product.child_products || [];
        const rows = variants.length
            ? variants.map((v) => ({
                  parentCode: product.code,
                  variantCode: v.code || null,
                  sku: v.code || '',
                  barcode: v.ean_code || null,
                  quantity: v.stock_amount || 0
              }))
            : [{
                  parentCode: product.code,
                  variantCode: null,
                  sku: product.code || '',
                  barcode: product.ean_code || null,
                  quantity: product.stock_amount || 0
              }];
        for (const row of rows) {
            // Drop SKU-less rows and collapse any accidental duplicate SKU within our own
            // catalogue (first wins) — pushing the same inventory item twice is pointless.
            if (!row.sku || seen.has(row.sku)) continue;
            seen.add(row.sku);
            items.push(row);
        }
    }
    return items;
}

/**
 * The Own Source equivalent of {@link buildScope} (design §8.3): reads the published/active
 * `external_products` for a feed and returns the IDENTICAL `{ products, items }` contract. The
 * docs are already in the internal product shape, so everything downstream (matching, price via
 * {@link resolvePushPrice}, tags via {@link resolveTagsArray}, create/content/image phases) is
 * untouched — the engine is brand-blind.
 */
async function buildExternalScope(feedId) {
    const products = await externalProducts.readPublished(feedId);
    return { products, items: itemsFromProducts(products) };
}

/**
 * Reads a source's pricing settings once, already sanitized, into the bundle every price-producing
 * function takes. Keeping them together is what stops each new price transform from adding another
 * positional argument to three call sites — and it's the single place a source's pricing is read.
 *
 * @param {object} cfg a scope-resolved config (see {@link resolveScopeConfig})
 */
function resolvePriceOpts(cfg) {
    return {
        pricelistPriority: cfg.pricelistPriority || [],
        vatMode: cfg.priceVatMode || 'inclusive',
        futureGuard: cfg.futureDatedGuard !== false,
        factor: normalizePriceFactor(cfg.priceFactor),
        rounding: normalizePriceRounding(cfg.priceRounding),
        // Compare-at ("was") price source + which fields the portal owns + merchant-sale policy.
        compareAtPricelist: normalizeCompareAtPricelist(cfg.compareAtPricelist),
        priceFields: normalizePriceFields(cfg.priceFields),
        existingSalePolicy: normalizeExistingSalePolicy(cfg.existingSalePolicy)
    };
}

/**
 * Resolves the single price to push for a variant: picks the winning pricelist via the
 * connection's priority (reusing {@link getPriceFromPriority}), optionally dropping
 * future-dated lists first (Q5 guard), then applies the VAT mode (Q4).
 *
 * `pricelist[].price` is the NET (ex-VAT) figure — matching the existing exports, where
 * "Price" is net and "Price with VAT" = net × (1 + vat/100). So:
 *   - `inclusive` → push the gross price  (net × (1 + vat/100))
 *   - `exclusive` → push the net price    (as stored)
 *
 * Then the source's price FACTOR — a multiplier for stores that sell the catalogue in another
 * currency or at a fixed uplift (e.g. 11.4). It keeps its full precision (up to 6 dp).
 *
 * Then the source's ROUNDING rule snaps that amount to a shelf price ("always end in 9", "nearest
 * 0.05"). Factor before rounding, never the reverse: a factor is a unit conversion, so rounding
 * first and converting after would destroy the ending the partner asked for (2039 × 11.4).
 *
 * Only the final amount is turned into the 2-dp string Shopify stores, once. A source with neither
 * setting gets factor `1` and a disabled rule → the exact price it pushed before.
 *
 * @param {object} variant
 * @param {object} priceOpts from {@link resolvePriceOpts}
 * @param {number} nowMs
 * @returns {string|null} price as a 2-dp string, or null when nothing resolvable
 */
function resolvePushPrice(variant, priceOpts, nowMs) {
    const { pricelistPriority, vatMode, futureGuard, factor, rounding } = priceOpts;
    let v = variant;
    if (futureGuard && Array.isArray(variant.pricelist)) {
        v = { ...variant, pricelist: variant.pricelist.filter((pl) => !pl.valid_from || new Date(pl.valid_from).getTime() <= nowMs) };
    }
    const r = getPriceFromPriority(v, pricelistPriority);
    if (!r || !r.price) return null;
    const price = vatMode === 'inclusive' ? r.price * (1 + (r.vat || 0) / 100) : r.price;
    return toMoneyString(applyPriceRounding(price * factor, rounding));
}

/**
 * Resolves the compare-at ("was") price for a variant from the ONE pricelist the source named
 * (`compareAtPricelist`), through the same pipeline as the sell price — future-dated guard,
 * VAT mode, factor, rounding — so the two numbers are always in the same units.
 *
 * Looks the list up by name directly rather than via {@link getPriceFromPriority}: that helper
 * falls back to `pricelist[0]` when nothing matches, which here would silently strike through
 * the wrong list's price.
 *
 * Returns the RAW amount. Whether it is worth sending (it must be HIGHER than the price the
 * store will sell at, or Shopify shows no sale) is the caller's call — the floor is the pushed
 * price on most paths but the LIVE price when the source doesn't manage `price` at all.
 *
 * @returns {string|null} 2-dp string, or null when the list is absent/unstarted/empty
 */
function resolvePushCompareAt(variant, priceOpts, nowMs) {
    const { compareAtPricelist, vatMode, futureGuard, factor, rounding } = priceOpts;
    if (!compareAtPricelist || !Array.isArray(variant.pricelist)) return null;
    const pl = variant.pricelist.find((p) => p && p.name === compareAtPricelist);
    if (!pl || !pl.price) return null;
    if (futureGuard && pl.valid_from && new Date(pl.valid_from).getTime() > nowMs) return null;
    const gross = vatMode === 'inclusive' ? pl.price * (1 + (pl.vat || 0) / 100) : pl.price;
    return toMoneyString(applyPriceRounding(gross * factor, rounding));
}

/** A compare-at only counts when it is strictly above the sell price; otherwise it is cleared. */
function compareAtAbove(compareAt, floor) {
    return compareAt != null && floor != null && Number(compareAt) > Number(floor) ? compareAt : null;
}

/** Both prices a to-be-created variant is born with. `compareAtPrice` null = don't send. */
function resolveCreatePrices(v, priceOpts, nowMs) {
    const price = resolvePushPrice(v, priceOpts, nowMs);
    const { wantC } = wantedFields(priceOpts);
    // A created variant is a fresh listing, so it gets the compare-at even under
    // `compare_at_only` — but never without a real price to sit next to (no floor → no sale).
    const compareAtPrice = wantC && price != null ? compareAtAbove(resolvePushCompareAt(v, priceOpts, nowMs), price) : null;
    return { price: price || '0.00', compareAtPrice };
}

const money = (v) => Number(v).toFixed(2);
const moneyOrNull = (v) => (v == null ? null : money(v));

/**
 * Pushes one batch of inventory quantities. Returns a per-SKU outcome map so the caller can
 * record map state. Never throws — a failed batch marks its own SKUs as errored and is
 * reported, so it can't take down sibling batches (design §8.6).
 *
 * @returns {Promise<Map<string, { ok:boolean, error:string|null }>>}
 */
async function pushBatch(shop, token, locationId, jobId, batch) {
    const outcomes = new Map();
    const quantities = batch.map((it) => ({
        inventoryItemId: it.shopifyInventoryItemId,
        locationId,
        quantity: it.quantity,
        // `changeFromQuantity` is mandatory on 2026-04 (must be present even if null). null
        // skips the compare-and-swap check — correct here: the portal is the source of truth
        // and overwrites absolute quantities. (Replaces the removed `ignoreCompareQuantity`.)
        changeFromQuantity: null
    }));
    const input = {
        name: 'available',
        reason: 'correction',
        referenceDocumentUri: `${PORTAL_APP_NS}/SyncJob/${jobId}`,
        quantities
    };
    // Stable per (run, batch) so the throttle-retry inside graphqlRequest is deduplicated by
    // Shopify rather than re-applied. A fresh run gets a fresh key (a new logical write).
    const idempotencyKey = crypto.randomUUID();

    try {
        const data = await graphqlRequest(shop, token, INVENTORY_SET_MUTATION, { input, idempotencyKey });
        const userErrors = data?.inventorySetQuantities?.userErrors || [];
        // Map any per-item userError back to its SKU via the numeric index in the field path
        // (e.g. ["input","quantities","3","quantity"]). Errors without an index taint the batch.
        const erroredIdx = new Map();
        let batchLevelError = null;
        for (const ue of userErrors) {
            const idxSeg = (ue.field || []).find((f) => /^\d+$/.test(f));
            if (idxSeg != null) erroredIdx.set(Number(idxSeg), ue.message);
            else batchLevelError = ue.message;
        }
        batch.forEach((it, i) => {
            const err = erroredIdx.get(i) || batchLevelError;
            outcomes.set(it.sku, { ok: !err, error: err || null });
        });
    } catch (err) {
        // Transport/GraphQL/throttle-exhausted failure — whole batch errored, surface once.
        for (const it of batch) outcomes.set(it.sku, { ok: false, error: err.message });
    }
    return outcomes;
}

// Order-independent, whitespace-trimmed key for a tag list so reordered/identical tag sets
// compare equal (Shopify returns tags alphabetised — a plain join would always "differ").
function tagsKey(tags) {
    return [...(tags || [])].map((t) => String(t).trim()).filter(Boolean).sort().join('');
}

// True when the LIVE store content diverges from what the portal wants to push — i.e. a merchant
// edited the title/description/tags in Shopify (or the source changed and the store is stale).
// descriptionHtml is trimmed before comparing (Shopify may re-serialise leading/trailing space).
function contentDrifted(candidate, live) {
    if (candidate.wantContent) {
        if ((candidate.product.title || '') !== (live.title || '')) return true;
        if ((candidate.product.descriptionHtml || '').trim() !== (live.descriptionHtml || '').trim()) return true;
    }
    // The review tags are not the source's to manage: compare without them.
    if (candidate.wantTags && tagsKey(candidate.product.tags) !== tagsKey((live.tags || []).filter((t) => !isReservedTag(t)))) return true;
    return false;
}

// Batched fetch of current title/description/tags for the given product ids (200 per call).
async function fetchLiveContent(shop, token, productIds) {
    const out = new Map();
    const ids = [...new Set(productIds.filter(Boolean))];
    const CHUNK = 200;
    for (let i = 0; i < ids.length; i += CHUNK) {
        const data = await graphqlRequest(shop, token, PRODUCT_CONTENT_QUERY, { ids: ids.slice(i, i + CHUNK) });
        for (const n of data?.nodes || []) {
            if (n && n.id) out.set(n.id, { title: n.title || '', descriptionHtml: n.descriptionHtml || '', tags: n.tags || [] });
        }
    }
    return out;
}

// Batched fetch of current variant prices (variantId → { price, compareAtPrice|null }), for price
// drift detection and merchant-sale detection.
async function fetchLivePrices(shop, token, variantIds) {
    const out = new Map();
    const ids = [...new Set(variantIds.filter(Boolean))];
    const CHUNK = 200;
    for (let i = 0; i < ids.length; i += CHUNK) {
        const data = await graphqlRequest(shop, token, VARIANT_PRICE_QUERY, { ids: ids.slice(i, i + CHUNK) });
        for (const n of data?.nodes || []) {
            if (n && n.id) out.set(n.id, { price: n.price, compareAtPrice: n.compareAtPrice ?? null });
        }
    }
    return out;
}

// Batched fetch of each product's CURRENTLY-published publication ids (productId → sorted id[]).
async function fetchLivePublications(shop, token, productIds) {
    const out = new Map();
    const ids = [...new Set(productIds.filter(Boolean))];
    const CHUNK = 200;
    for (let i = 0; i < ids.length; i += CHUNK) {
        const data = await graphqlRequest(shop, token, PRODUCT_PUBLICATIONS_QUERY, { ids: ids.slice(i, i + CHUNK) });
        for (const n of data?.nodes || []) {
            if (!n || !n.id) continue;
            const pubIds = (n.resourcePublications?.nodes || [])
                .filter((rp) => rp.isPublished && rp.publication?.id)
                .map((rp) => rp.publication.id)
                .sort();
            out.set(n.id, pubIds);
        }
    }
    return out;
}

/**
 * Phase C — pushes variant prices and product content for MATCHED products. Per the ownership
 * contract (design §9) the portal overwrites the fields it manages (price, title, description,
 * tags) on every sync.
 *
 * Runs in `portal_authoritative` (everything it manages) and — with `pricesOnly` — in
 * `create_then_handoff`, where PRICE is a live field like stock: a handed-off listing keeps
 * getting the current price so the store can never sell at a stale one. Title, description, tags,
 * option names and channels stay hands-off in that mode, which is what the handoff protects.
 *
 * Both prices and content are drift-gated against the LIVE store (not just a local source hash):
 * the current Shopify variant prices and title/description/tags are fetched and a push happens
 * whenever they differ from the portal's source — so a merchant editing a managed field in Shopify
 * is overwritten on the next run (the whole point of authoritative mode). If a live fetch fails the
 * step falls back to the old source-hash gate for that run. A failed product never blocks the rest;
 * failures are reported and the hash is NOT advanced, so the next run retries.
 *
 * Mutates `counts` (pricesPushed / contentPushed / failed) and appends to `errors`.
 */
async function pushPortalAuthoritative({ connection, token, scopedProducts, matchInfoBySku, existingMap, exportConfig, counts, errors, staleSkus, unmatched, pricesOnly = false }) {
    const cfg = connection.config || {};
    const wantPrices = !!cfg.syncPrices;
    const wantContent = !pricesOnly && !!cfg.syncDescriptions;
    // Tags are managed independently of the title/description (own toggle). `syncTags` defaults
    // ON for back-compat (tags used to ride along with content).
    const wantTags = !pricesOnly && cfg.syncTags !== false;
    if (!wantPrices && !wantContent && !wantTags) return;

    const priceOpts = resolvePriceOpts(cfg);
    // Per-source title prefix (e.g. "WINDSURF -" or "{vendor} -"). It's part of the pushed title, so it also
    // feeds the contentHash below — changing the prefix re-pushes every title on the next sync.
    const titlePrefix = cfg.titlePrefix || '';
    const nowMs = Date.now();
    const shop = connection.shopDomain;

    // Records a SKU whose Shopify target was deleted: queue its map row for removal and report
    // it once (dedup against rows the stock push already flagged).
    const markStale = (parentCode, skus) => {
        for (const sku of skus) {
            if (staleSkus.has(sku)) continue;
            staleSkus.add(sku);
            unmatched.push({ sku, parentCode, reason: 'Removed in Shopify — will re-match next sync', tone: 'amber' });
        }
    };

    const priceOps = []; // { parentCode, productId, variants:[{id,price?,compareAtPrice?}], hashes:[{sku,priceHash,lastCompareAt?}] }
    const contentOps = []; // { parentCode, product:{id,title,descriptionHtml,tags}, skus:[], contentHash }
    const priceCandidates = []; // every price-managed variant; filtered to priceOps by live drift
    const cfgWant = wantedFields(priceOpts); // which of price / compareAtPrice this source owns
    const salePolicy = priceOpts.existingSalePolicy;
    const contentCandidates = []; // every content-managed product; filtered to contentOps by live drift

    for (const product of scopedProducts) {
        const variants = product.child_products || [];
        const variantList = variants.length ? variants : [product];
        const matched = variantList
            .map((v) => {
                const sku = (variants.length ? v.code : product.code) || '';
                return { v, sku, info: matchInfoBySku.get(sku) };
            })
            .filter((x) => x.sku && x.info && x.info.shopifyVariantId);
        if (!matched.length) continue;
        const productId = matched[0].info.shopifyProductId;
        if (!productId) continue;

        if (wantPrices && (cfgWant.wantP || cfgWant.wantC)) {
            for (const { v, sku, info } of matched) {
                const price = resolvePushPrice(v, priceOpts, nowMs);
                if (price == null) continue; // nothing resolvable — leave the variant's price alone
                // Raw compare-at; the "not above the sell price → clear" floor is applied per
                // variant below, because the floor is the LIVE price when `price` isn't pushed.
                const compareAtRaw = cfgWant.wantC ? resolvePushCompareAt(v, priceOpts, nowMs) : null;
                priceCandidates.push({ parentCode: product.code, productId, variantId: info.shopifyVariantId, sku, price, compareAtRaw });
            }
        }

        if (wantContent || wantTags) {
            // Only set the fields this source manages — title/description (wantContent) and/or
            // tags (wantTags) — so one can be pushed without clobbering the other.
            const productUpdate = { id: productId };
            const hashParts = {};
            if (wantContent) {
                productUpdate.title = applyTitlePrefix(product.product_name || '', titlePrefix, product, exportConfig);
                productUpdate.descriptionHtml = product.detailed_description || product.short_description || '';
                hashParts.title = productUpdate.title;
                hashParts.descriptionHtml = productUpdate.descriptionHtml;
            }
            if (wantTags) {
                productUpdate.tags = resolveTagsArray(product, exportConfig) || [];
                hashParts.tags = productUpdate.tags;
            }
            const contentHash = sha1(JSON.stringify(hashParts));
            contentCandidates.push({
                parentCode: product.code, productId, product: productUpdate,
                skus: matched.map((m) => m.sku), contentHash, wantContent, wantTags
            });
        }
    }

    // Prices, like content, are drift-corrected against the LIVE store so a merchant editing a
    // variant price in Shopify is overwritten. Drifted variants are re-grouped into per-product ops
    // (the bulk price mutation is keyed by product). Live-fetch failure falls back to the old
    // per-variant source-hash gate — but ONLY under the `overwrite` policy: every other policy
    // exists to protect a merchant-made sale, which is only visible in the live data, so guessing
    // there would overwrite exactly what the partner asked to keep. Those skip the run instead.
    if (priceCandidates.length) {
        let livePriceById = null;
        try {
            livePriceById = await fetchLivePrices(shop, token, priceCandidates.map((c) => c.variantId));
        } catch (e) {
            console.error(`[shopify] price drift fetch failed (${shop}):`, e.message);
            if (salePolicy !== 'overwrite') {
                errors.push({ parentCode: '*', error: `price: live price fetch failed — prices skipped this run (sale policy "${salePolicy}" needs the live store)` });
                priceCandidates.length = 0;
            }
        }
        const byProduct = new Map();
        for (const c of priceCandidates) {
            const row = existingMap.get(c.sku);
            let wantP = cfgWant.wantP;
            let wantC = cfgWant.wantC;
            let compareAt = wantC ? compareAtAbove(c.compareAtRaw, c.price) : undefined;
            let drifted;
            if (livePriceById) {
                const live = livePriceById.get(c.variantId);
                if (!live) continue; // variant gone — stale path handles it
                // A merchant-made sale = a live compare-at that ISN'T the one the portal last
                // pushed (or, for rows from before compare-at tracking, isn't what it would push
                // now). The portal's own compare-at must never count as "the merchant's sale",
                // or `leave` would freeze every variant after its first push.
                const ours = row?.lastCompareAt !== undefined ? row.lastCompareAt : compareAt;
                const hasSale = live.compareAtPrice != null && moneyOrNull(live.compareAtPrice) !== moneyOrNull(ours);
                const decided = applySalePolicy({ wantP, wantC }, salePolicy, hasSale);
                if (decided.skipped) { counts.salesLeft += 1; continue; }
                ({ wantP, wantC } = decided);
                // Not pushing `price` → the store keeps selling at the LIVE price, so that is the
                // floor the compare-at has to clear.
                compareAt = wantC ? compareAtAbove(c.compareAtRaw, wantP ? c.price : live.price) : undefined;
                const pDrift = wantP && money(live.price) !== money(c.price);
                const cDrift = wantC && moneyOrNull(live.compareAtPrice) !== moneyOrNull(compareAt);
                drifted = pDrift || cDrift;
            } else {
                drifted = row?.priceHash !== sha1(priceHashInput({ price: wantP ? c.price : undefined, compareAt }));
            }
            if (!drifted) continue;
            let g = byProduct.get(c.productId);
            if (!g) { g = { parentCode: c.parentCode, productId: c.productId, variants: [], hashes: [] }; byProduct.set(c.productId, g); }
            const input = { id: c.variantId };
            if (wantP) input.price = c.price;
            if (wantC) input.compareAtPrice = compareAt; // null CLEARS a stale compare-at — the portal owns the field
            g.variants.push(input);
            g.hashes.push({
                sku: c.sku,
                priceHash: sha1(priceHashInput({ price: wantP ? c.price : undefined, compareAt })),
                lastCompareAt: wantC ? compareAt : undefined
            });
        }
        for (const g of byProduct.values()) priceOps.push(g);
    }

    // Decide which content candidates actually need a push by comparing against the LIVE store, so
    // a merchant's in-Shopify edit (title/description/tags) is caught and overwritten. If the live
    // fetch fails, fall back to the old source-hash gate — still pushes genuine source changes,
    // just can't see in-store drift that run.
    if (contentCandidates.length) {
        let liveById = null;
        try {
            liveById = await fetchLiveContent(shop, token, contentCandidates.map((c) => c.productId));
        } catch (e) {
            console.error(`[shopify] content drift fetch failed, falling back to source-hash gate (${shop}):`, e.message);
        }
        for (const c of contentCandidates) {
            const op = { parentCode: c.parentCode, product: c.product, skus: c.skus, contentHash: c.contentHash };
            if (liveById) {
                const live = liveById.get(c.productId);
                if (!live) continue; // vanished in store — existence/stale paths handle it, not content
                if (!contentDrifted(c, live)) continue;
                // `tags` replaces the whole list, so carry the review tags a product still has —
                // stripping `awaiting-review` would drop a draft out of the review queue.
                const reserved = (live.tags || []).filter(isReservedTag);
                if (c.wantTags && reserved.length) op.product = { ...c.product, tags: [...c.product.tags, ...reserved] };
                contentOps.push(op);
            } else if (existingMap.get(c.skus[0])?.contentHash !== c.contentHash) {
                // Blind to the live tags, a tag write could strip the review tags: leave tags to a
                // run that can read them, and push only title/description now.
                if (c.wantTags) {
                    if (!c.wantContent) continue;
                    op.product = { ...c.product };
                    delete op.product.tags;
                    op.contentHash = undefined; // tags not pushed → do not record them as synced
                }
                contentOps.push(op);
            }
        }
    }

    const hashUpdates = [];

    await queue.mapWithConcurrency(priceOps, async (op) => {
        try {
            const data = await graphqlRequest(shop, token, VARIANTS_PRICE_MUTATION, { productId: op.productId, variants: op.variants });
            const ue = data?.productVariantsBulkUpdate?.userErrors || [];
            const msg = ue.map((e) => e.message).join('; ');
            if (ue.length && isStaleError(msg)) {
                markStale(op.parentCode, op.hashes.map((h) => h.sku));
            } else if (ue.length) {
                counts.failed += op.variants.length;
                errors.push({ parentCode: op.parentCode, error: `price: ${msg}` });
            } else {
                counts.pricesPushed += op.variants.length;
                counts.compareAtPushed += op.variants.filter((v) => 'compareAtPrice' in v).length;
                for (const h of op.hashes) hashUpdates.push({ sku: h.sku, priceHash: h.priceHash, lastCompareAt: h.lastCompareAt });
            }
        } catch (e) {
            if (isStaleError(e.message)) markStale(op.parentCode, op.hashes.map((h) => h.sku));
            else { counts.failed += op.variants.length; errors.push({ parentCode: op.parentCode, error: `price: ${e.message}` }); }
        }
    });

    await queue.mapWithConcurrency(contentOps, async (op) => {
        try {
            const data = await graphqlRequest(shop, token, PRODUCT_UPDATE_MUTATION, { product: op.product });
            const ue = data?.productUpdate?.userErrors || [];
            const msg = ue.map((e) => e.message).join('; ');
            if (ue.length && isStaleError(msg)) {
                markStale(op.parentCode, op.skus);
            } else if (ue.length) {
                counts.failed += 1;
                errors.push({ parentCode: op.parentCode, error: `content: ${msg}` });
            } else {
                counts.contentPushed += 1;
                for (const sku of op.skus) hashUpdates.push({ sku, contentHash: op.contentHash });
            }
        } catch (e) {
            if (isStaleError(e.message)) markStale(op.parentCode, op.skus);
            else { counts.failed += 1; errors.push({ parentCode: op.parentCode, error: `content: ${e.message}` }); }
        }
    });

    // Merge price + content hash updates per SKU, then persist in one pass.
    if (hashUpdates.length) {
        const bySku = new Map();
        for (const h of hashUpdates) {
            const cur = bySku.get(h.sku) || { sku: h.sku };
            if (h.priceHash !== undefined) cur.priceHash = h.priceHash;
            if (h.lastCompareAt !== undefined) cur.lastCompareAt = h.lastCompareAt;
            if (h.contentHash !== undefined) cur.contentHash = h.contentHash;
            bySku.set(h.sku, cur);
        }
        await productMap.bulkSetHashes(connection._id, [...bySku.values()]);
    }
}

/**
 * Phase C addendum — keeps the variant option NAME of EXISTING products in line with the
 * configured one (the scope's `variantOptionName` override, or the export's own Option1
 * setting for Patrik sources). portal_authoritative only — it's a managed structural field.
 *
 * Deliberately runs ONLY when a name is explicitly configured: a source that just relies on
 * the bare 'Size' default never mass-renames a store that already uses its own option names
 * (translations, "Volume", …). No-variant products use Shopify's reserved Title / Default
 * Title option and are always skipped.
 *
 * Cost: one bulk options read per 250 matched products per run; a rename mutation only for
 * actual mismatches, so a settled store is read-only here.
 */
async function pushOptionRenames({ connection, token, scopedProducts, matchInfoBySku, exportConfig, counts, errors }) {
    const cfg = connection.config || {};
    const desired = (cfg.variantOptionName || '').trim() || (exportConfig?.option1Name || '').trim();
    if (!desired || desired === 'Title') return;
    const shop = connection.shopDomain;

    // Unique matched product ids — only products with REAL variants (no-variant → Title, skip).
    const byProductId = new Map(); // shopifyProductId → parentCode
    for (const product of scopedProducts) {
        const variants = product.child_products || [];
        if (!variants.length) continue;
        for (const v of variants) {
            const info = matchInfoBySku.get(v.code || '');
            if (info?.shopifyProductId) { byProductId.set(info.shopifyProductId, product.code); break; }
        }
    }
    if (!byProductId.size) return;

    // Bulk-read current option names; only mismatches become mutations.
    const ids = [...byProductId.keys()];
    const renameOps = [];
    for (let i = 0; i < ids.length; i += 250) {
        const batch = ids.slice(i, i + 250);
        let data;
        try {
            data = await graphqlRequest(shop, token, PRODUCT_OPTIONS_QUERY, { ids: batch });
        } catch (e) {
            errors.push({ error: `option name: could not read product options: ${e.message}` });
            continue;
        }
        for (const node of data?.nodes || []) {
            if (!node?.id || !Array.isArray(node.options)) continue;
            const opt = node.options.find((o) => o.position === 1) || node.options[0];
            // 'Title' is Shopify's no-real-options placeholder — renaming it would force real
            // options onto a default-variant product.
            if (!opt || opt.name === 'Title' || opt.name === desired) continue;
            renameOps.push({ productId: node.id, optionId: opt.id, parentCode: byProductId.get(node.id) });
        }
    }
    if (!renameOps.length) return;

    await queue.mapWithConcurrency(renameOps, async (op) => {
        try {
            const data = await graphqlRequest(shop, token, PRODUCT_OPTION_UPDATE_MUTATION, {
                productId: op.productId,
                option: { id: op.optionId, name: desired }
            });
            const ue = data?.productOptionUpdate?.userErrors || [];
            if (ue.length) {
                errors.push({ parentCode: op.parentCode, error: `option name: ${ue.map((e) => e.message).join('; ')}` });
            } else {
                counts.optionsRenamed += 1;
            }
        } catch (e) {
            errors.push({ parentCode: op.parentCode, error: `option name: ${e.message}` });
        }
    });
}

/**
 * Plans the option-value repair for ONE product, or null when there's nothing to do.
 *
 * A value is only touched when it is EXACTLY one of this product's catalogue SKUs — that is
 * unmistakably the old sizeless fallback we wrote ourselves; a label a merchant typed is never
 * overwritten. The replacement comes from the same resolver the create path uses, so a repaired
 * product ends up named exactly like a freshly-created one.
 */
function planOptionValueRepair(node, product) {
    if (!node?.id || !product || !Array.isArray(node.options)) return null;
    const opt = node.options.find((o) => o.position === 1) || node.options[0];
    // 'Title' is Shopify's no-real-options placeholder (Default Title) — never a size.
    if (!opt || opt.name === 'Title' || !Array.isArray(opt.optionValues)) return null;

    const variants = product.child_products || [];
    if (!variants.length) return null;
    const skus = new Set(variants.map((v) => v.code || '').filter(Boolean));
    const desiredBySku = resolveOptionValues(variants, (v) => v.code || '', variants, product.product_name);

    const updates = [];
    const targets = []; // every value's resulting name — used to catch duplicates before mutating
    for (const val of opt.optionValues) {
        const name = val.name || '';
        const desired = skus.has(name) ? (desiredBySku.get(name) || '') : '';
        const target = desired && desired !== name ? desired : name;
        targets.push(target);
        if (target !== name) updates.push({ id: val.id, name: target });
    }
    if (!updates.length) return null;
    // Two values renaming onto the same label would be rejected outright — leave the product alone
    // rather than half-renaming it (the next catalogue fix makes it resolvable).
    if (new Set(targets).size !== targets.length) return null;
    return { productId: node.id, optionId: opt.id, parentCode: product.code, updates };
}

/**
 * Phase C addendum — repairs variant option VALUES on EXISTING products that an older sync named
 * after the SKU because the variant carried no `size` (the store showed "P06210004050" where
 * "500 cm2" belongs). portal_authoritative only — option values are a managed structural field
 * there, and merchant-typed labels are left untouched by construction (see
 * {@link planOptionValueRepair}).
 *
 * Cost: one bulk options read per 250 matched products per run; a mutation only for products that
 * still carry a SKU-named value, so a repaired store is read-only here from the next run on.
 */
async function pushOptionValueRepairs({ connection, token, scopedProducts, matchInfoBySku, counts, errors }) {
    const shop = connection.shopDomain;

    // shopifyProductId → catalogue parent. Only products with REAL variants (no-variant products
    // use Shopify's reserved Title / Default Title and are skipped).
    const productById = new Map();
    for (const product of scopedProducts) {
        for (const v of product.child_products || []) {
            const info = matchInfoBySku.get(v.code || '');
            if (info?.shopifyProductId) { productById.set(info.shopifyProductId, product); break; }
        }
    }
    if (!productById.size) return;

    const ids = [...productById.keys()];
    const ops = [];
    for (let i = 0; i < ids.length; i += 250) {
        const batch = ids.slice(i, i + 250);
        let data;
        try {
            data = await graphqlRequest(shop, token, PRODUCT_OPTION_VALUES_QUERY, { ids: batch });
        } catch (e) {
            errors.push({ error: `option value: could not read product options: ${e.message}` });
            continue;
        }
        for (const node of data?.nodes || []) {
            const op = planOptionValueRepair(node, productById.get(node?.id));
            if (op) ops.push(op);
        }
    }
    if (!ops.length) return;

    await queue.mapWithConcurrency(ops, async (op) => {
        try {
            const data = await graphqlRequest(shop, token, PRODUCT_OPTION_VALUES_UPDATE_MUTATION, {
                productId: op.productId,
                option: { id: op.optionId },
                optionValuesToUpdate: op.updates
            });
            const ue = data?.productOptionUpdate?.userErrors || [];
            if (ue.length) errors.push({ parentCode: op.parentCode, error: `option value: ${ue.map((e) => e.message).join('; ')}` });
            else counts.optionValuesFixed += op.updates.length;
        } catch (e) {
            errors.push({ parentCode: op.parentCode, error: `option value: ${e.message}` });
        }
    });
}

/**
 * The address Shopify should FETCH an image from.
 *
 * Catalogue image URLs sometimes carry raw non-ASCII characters or spaces in their path — most
 * often "∅" (U+2205, the empty-set sign typists reach for instead of the diameter sign Ø), as in
 * `…/mast-∅-1114-mm.png`. Shopify requests `originalSource` verbatim and such a URL comes back as
 * FAILED media, so the path is percent-encoded here (`WHATWG URL` encodes on parse: `∅` →
 * `%E2%88%85`, and an already-encoded path is left alone rather than double-encoded).
 *
 * The RAW catalogue URL stays the media `alt` — that's the identity every reconcile matches media
 * by, and re-keying it would make every image already in the store look missing.
 */
const toFetchableUrl = (url) => {
    try { return new URL(url).toString(); } catch { return url; }
};

/** First non-FAILED media node per alt URL (the alts we stamp are the source URLs). */
const mediaIndexByAlt = (prod) => {
    const byAlt = new Map();
    for (const n of prod?.media?.nodes || []) {
        if (n.alt && n.status !== 'FAILED' && !byAlt.has(n.alt)) byAlt.set(n.alt, n);
    }
    return byAlt;
};

/**
 * Re-fetches the product until freshly-added media has finished Shopify-side processing
 * (linking and reliable reordering both need settled media). Bounded poll — anything still
 * processing after it is picked up on the next sync (authoritative re-checks every run).
 */
async function settleMedia({ shop, token, op, firstLoad, addedNow, desired }) {
    let prod = firstLoad;
    const refetch = async () => (await graphqlRequest(shop, token, PRODUCT_MEDIA_QUERY, { id: op.productId }))?.product;
    const pending = () => (prod?.media?.nodes || []).some(
        (n) => n.alt && desired.has(n.alt) && n.status !== 'READY' && n.status !== 'FAILED'
    );
    if (addedNow) { await sleep(1500); prod = await refetch(); }
    for (let i = 0; i < 5 && pending(); i++) { await sleep(2000); prod = await refetch(); }
    return prod || firstLoad;
}

/**
 * portal_authoritative only: the gallery ORDER is managed too. A re-added image lands at the
 * END of the gallery (and merchants can drag-sort), so whenever our media's order drifts from
 * the catalogue's image order it is restored — our media moves to the front in catalogue
 * order; merchant-added media keeps its relative order after it. Fires only on actual drift
 * (the reorder is an async Shopify job).
 */
async function reorderGallery({ shop, token, op, prod, counts, errors }) {
    const byAlt = mediaIndexByAlt(prod);
    const desiredIds = op.images.map((url) => byAlt.get(url)?.id).filter(Boolean);
    const currentIds = (prod?.media?.nodes || []).map((n) => n.id);
    if (desiredIds.every((id, i) => currentIds[i] === id)) return; // already in order
    const moves = desiredIds.map((id, i) => ({ id, newPosition: String(i) }));
    const data = await graphqlRequest(shop, token, PRODUCT_REORDER_MEDIA_MUTATION, { id: op.productId, moves });
    const ue = data?.productReorderMedia?.mediaUserErrors || [];
    if (ue.length) { counts.failed += 1; errors.push({ parentCode: op.parentCode, error: `image order: ${ue.map((e) => e.message).join('; ')}` }); }
}

/**
 * (Re)links each variant to its own image (`variant.images[0]`), matched by media alt. Runs
 * after the gallery reconcile because both halves of the same problem end here: a media
 * deleted in Shopify takes its variant link down with it (the re-added copy is a NEW media
 * id), and media pushed onto an already-existing matched product lands in the gallery only,
 * never linked to a variant. An append is paired with a detach of any OTHER portal-managed
 * media still linked to that variant (so the right image shows); merchant-added variant media
 * is never touched. Takes the settled product from {@link settleMedia} (media must be READY).
 */
async function linkVariantImages({ shop, token, op, prod, desired, counts, errors }) {
    const wants = (op.variantWants || []).filter((w) => desired.has(w.url));
    if (!wants.length) return;

    const byAlt = mediaIndexByAlt(prod);
    const variantsBySku = new Map((prod?.variants?.nodes || []).map((v) => [v.sku, v]));
    const appends = [];
    const detaches = [];
    for (const w of wants) {
        const variant = variantsBySku.get(w.sku);
        const media = byAlt.get(w.url);
        if (!variant || !media || media.status !== 'READY') continue; // not linkable this run
        const linked = variant.media?.nodes || [];
        if (linked.some((m) => m.id === media.id)) continue; // already correct
        const stale = linked.filter((m) => m.alt && desired.has(m.alt)).map((m) => m.id);
        if (stale.length) detaches.push({ variantId: variant.id, mediaIds: stale });
        appends.push({ variantId: variant.id, mediaIds: [media.id] });
    }

    if (detaches.length) {
        const d = await graphqlRequest(shop, token, VARIANT_DETACH_MEDIA_MUTATION, { productId: op.productId, variantMedia: detaches });
        const ue = d?.productVariantDetachMedia?.userErrors || [];
        if (ue.length) { counts.failed += 1; errors.push({ parentCode: op.parentCode, error: `variant images (detach): ${ue.map((e) => e.message).join('; ')}` }); return; }
    }
    if (appends.length) {
        const a = await graphqlRequest(shop, token, VARIANT_APPEND_MEDIA_MUTATION, { productId: op.productId, variantMedia: appends });
        const ue = a?.productVariantAppendMedia?.userErrors || [];
        if (ue.length) { counts.failed += 1; errors.push({ parentCode: op.parentCode, error: `variant images: ${ue.map((e) => e.message).join('; ')}` }); return; }
        counts.variantImagesLinked += appends.length;
    }
}

/**
 * Image sync (Phase D) — pushes the parent gallery + variant images for matched products.
 *
 * Every image WE add carries `alt = its source URL`, which is the reliable key for telling
 * which of our images are currently present (Shopify rehosts images on its CDN, so the URL is
 * otherwise unrecoverable). So:
 *   - `authoritative` (portal_authoritative): the portal OWNS the images. Each sync it compares
 *     our desired set to the media currently present (by alt) and **re-adds any that are
 *     missing** — whether one image was deleted or all of them — without duplicating the ones
 *     still there. New catalogue images are added too. Media stuck in FAILED is dropped first
 *     (a failed node still carries our alt and would mask the image as "present" forever).
 *     Each variant is then (re)linked to its own image ({@link linkVariantImages}).
 *   - non-authoritative (create_then_handoff): media-less guard — only fill products that have
 *     NO media (the ones we created), never re-touch existing/partner media. Variants are
 *     linked once, at that fill. A product in `resumed` (made by the portal, its run was lost) that has
 *     only our own pictures gets the missing ones and the links.
 *
 * Mutates `counts`/`errors`, marks stale targets.
 */
async function pushImages({ connection, token, scopedProducts, matchInfoBySku, existingMap, counts, errors, staleSkus, unmatched, authoritative, resumed = new Set() }) {
    const shop = connection.shopDomain;
    const markStale = (parentCode, skus) => {
        for (const sku of skus) {
            if (staleSkus.has(sku)) continue;
            staleSkus.add(sku);
            unmatched.push({ sku, parentCode, reason: 'Removed in Shopify — will re-match next sync', tone: 'amber' });
        }
    };

    const imageOps = [];
    for (const product of scopedProducts) {
        const variants = product.child_products || [];
        const variantList = variants.length ? variants : [product];
        const matched = variantList
            .map((v) => ({ sku: (variants.length ? v.code : product.code) || '' }))
            .filter((x) => x.sku && matchInfoBySku.get(x.sku)?.shopifyProductId);
        if (!matched.length) continue;
        const firstSku = matched[0].sku;
        const productId = matchInfoBySku.get(firstSku).shopifyProductId;
        const variantImages = (product.child_products || []).flatMap((v) => v.images || []);
        const images = [...new Set([...(product.images || []), ...variantImages])].filter(Boolean);
        if (!images.length) continue;
        const imageHash = sha1(images.join('|'));
        // Non-authoritative: once handled (imageHash matches), skip — don't even re-query.
        // Authoritative: always check, to catch images deleted in Shopify since last sync.
        if (!authoritative && existingMap.get(firstSku)?.imageHash === imageHash) continue;
        // Each variant's own image (its first), for the variant-link pass.
        const variantWants = variants
            .map((v) => ({ sku: v.code || '', url: (v.images || [])[0] || null }))
            .filter((w) => w.sku && w.url && matchInfoBySku.get(w.sku)?.shopifyProductId);
        imageOps.push({ parentCode: product.code, productId, images, skus: matched.map((m) => m.sku), imageHash, variantWants });
    }
    if (!imageOps.length) return;

    const hashUpdates = [];
    await queue.mapWithConcurrency(imageOps, async (op) => {
        try {
            const desired = new Set(op.images);
            const firstLoad = (await graphqlRequest(shop, token, PRODUCT_MEDIA_QUERY, { id: op.productId }))?.product;
            let nodes = firstLoad?.media?.nodes || [];

            // Drop FAILED nodes carrying one of our alts so the image can be re-attempted.
            const failedNodes = nodes.filter((n) => n.status === 'FAILED' && desired.has(n.alt));
            if (failedNodes.length) {
                await graphqlRequest(shop, token, PRODUCT_DELETE_MEDIA_MUTATION, {
                    productId: op.productId, mediaIds: failedNodes.map((n) => n.id)
                }).catch(() => {});
                nodes = nodes.filter((n) => !failedNodes.includes(n));
            }

            // Which of our images are already on the product (matched by the alt we stamped).
            const presentUrls = new Set(nodes.map((n) => n.alt).filter(Boolean));

            const fillOn = !authoritative && resumed.has(op.parentCode) && nodes.every((n) => desired.has(n.alt));
            let toAdd;
            if (!authoritative && !fillOn) {
                // Fill only media-less products (created/handoff); never re-touch existing media.
                toAdd = nodes.length === 0 ? op.images : [];
            } else {
                // Re-add any of our images missing from the product (one or many).
                toAdd = op.images.filter((url) => !presentUrls.has(url));
            }

            if (toAdd.length) {
                const media = toAdd.map((url) => ({ originalSource: toFetchableUrl(url), alt: url, mediaContentType: 'IMAGE' }));
                const data = await graphqlRequest(shop, token, PRODUCT_UPDATE_MEDIA_MUTATION, { product: { id: op.productId }, media });
                const ue = data?.productUpdate?.userErrors || [];
                const msg = ue.map((e) => e.message).join('; ');
                if (ue.length && isStaleError(msg)) { markStale(op.parentCode, op.skus); return; }
                if (ue.length) { counts.failed += 1; errors.push({ parentCode: op.parentCode, error: `images: ${msg}` }); return; }
                counts.imagesPushed += toAdd.length;
            }

            // Gallery order + variant-image links: authoritative reconciles every run; handoff
            // only at its one-time fill (so created/filled products still get variant images).
            if (authoritative || fillOn || toAdd.length) {
                const settled = await settleMedia({ shop, token, op, firstLoad, addedNow: toAdd.length > 0, desired });
                // Order is managed in portal_authoritative — a re-added image lands at the END
                // of the gallery, so restore the catalogue order when it drifted.
                if (authoritative) await reorderGallery({ shop, token, op, prod: settled, counts, errors });
                await linkVariantImages({ shop, token, op, prod: settled, desired, counts, errors });
            }

            for (const sku of op.skus) hashUpdates.push({ sku, imageHash: op.imageHash });
        } catch (e) {
            if (isStaleError(e.message)) markStale(op.parentCode, op.skus);
            else { counts.failed += 1; errors.push({ parentCode: op.parentCode, error: `images: ${e.message}` }); }
        }
    });

    if (hashUpdates.length) await productMap.bulkSetHashes(connection._id, hashUpdates);
}

/**
 * Publication management (sales channels) — `portal_authoritative` only. The portal owns the
 * product, so its published channels are a managed field: every matched product is kept in
 * sync with the connection's `publicationIds` (published to the chosen channels, unpublished
 * from the rest). Delta-gated by a per-product `publishHash`, so it only fires when the
 * selection actually changed. No-op when no channels are selected (we don't unpublish
 * everything — that would hide the catalogue).
 */
async function pushPublications({ connection, token, scopedProducts, matchInfoBySku, existingMap, counts, errors }) {
    const desired = [...(connection.config?.publicationIds || [])].sort();
    if (!desired.length) return;

    let allPubIds = [];
    try {
        allPubIds = (await listPublications(connection.shopDomain, token)).map((p) => p.id);
    } catch (err) {
        console.error('[shopify] listPublications (publish step) failed:', err.message);
        return; // can't compute the complement → skip rather than guess
    }
    const complement = allPubIds.filter((id) => !desired.includes(id));
    const publishHash = sha1(desired.join(','));
    const shop = connection.shopDomain;

    // Candidate = every matched product; the live-drift pass below decides which actually need a
    // publish/unpublish. (Was gated on a config-only `publishHash`, which never noticed a merchant
    // changing a product's channels in-store — authoritative mode must overwrite that.)
    const candidates = [];
    for (const product of scopedProducts) {
        const variants = product.child_products || [];
        const variantList = variants.length ? variants : [product];
        const firstSku = variantList.map((v) => (variants.length ? v.code : product.code) || '').find((sku) => matchInfoBySku.get(sku)?.shopifyProductId);
        if (!firstSku) continue;
        candidates.push({ parentCode: product.code, productId: matchInfoBySku.get(firstSku).shopifyProductId, firstSku, skus: variantList.map((v) => (variants.length ? v.code : product.code) || '').filter((s) => matchInfoBySku.get(s)) });
    }
    if (!candidates.length) return;

    // Compare each product's CURRENT published channels against the managed selection; push only on
    // drift. Live-fetch failure falls back to the old config-only hash gate for this run.
    let livePubsById = null;
    try {
        livePubsById = await fetchLivePublications(shop, token, candidates.map((c) => c.productId));
    } catch (err) {
        console.error(`[shopify] publication drift fetch failed, falling back to hash gate (${shop}):`, err.message);
    }
    const ops = [];
    for (const c of candidates) {
        if (livePubsById) {
            const live = livePubsById.get(c.productId);
            if (!live) continue; // product gone — stale path handles it
            const current = live.filter((id) => allPubIds.includes(id)).join(',');
            if (current === desired.join(',')) continue; // already on exactly the managed channels
        } else if (existingMap.get(c.firstSku)?.publishHash === publishHash) {
            continue; // fallback: config unchanged
        }
        ops.push({ parentCode: c.parentCode, productId: c.productId, skus: c.skus });
    }
    if (!ops.length) return;

    const hashUpdates = [];
    await queue.mapWithConcurrency(ops, async (op) => {
        try {
            const pe = await publishToPublications(shop, token, op.productId, desired);
            const ue = complement.length ? await unpublishFromPublications(shop, token, op.productId, complement) : [];
            const msg = [...pe, ...ue].map((e) => e.message).join('; ');
            if (msg && isStaleError(msg)) return; // product gone — stale handler elsewhere cleans it
            if (msg) { counts.failed += 1; errors.push({ parentCode: op.parentCode, error: `publish: ${msg}` }); return; }
            counts.publishedProducts += 1;
            for (const sku of op.skus) hashUpdates.push({ sku, publishHash });
        } catch (e) {
            errors.push({ parentCode: op.parentCode, error: `publish: ${e.message}` });
        }
    });
    if (hashUpdates.length) await productMap.bulkSetHashes(connection._id, hashUpdates);
}

/** Our clock and Shopify's may differ by this much. */
const CLOCK_SKEW_MS = 60 * 1000;

/**
 * Which listings of a lost run are in the store AND the portal's own. A merchant can have made one
 * with the same SKU or barcode after our attempt failed, and that one is never touched. Ours is:
 *   - the listing whose id Shopify gave us, or
 *   - when its answer got lost, one with our source tag, our title and vendor, exactly our SKUs, and
 *     created after the attempt.
 * Variants added to a listing that was there before only count when that listing has our source tag.
 *
 * @returns {Promise<{ ours:Object[], doubtful:Object[] }>} what is in neither list is not in the store,
 *   or could not be checked now and stays for the next run
 */
async function sortUnfinished({ connection, token, unfinished, matchInfoBySku, errors }) {
    const ours = [];
    const doubtful = [];
    const toCheck = new Map();
    for (const u of unfinished) {
        const ids = new Set(u.variants.map((v) => matchInfoBySku.get(v.sku)?.shopifyProductId).filter(Boolean));
        if (!ids.size) continue;
        const [id] = ids;
        if (ids.size > 1 || (u.productId ? u.productId !== id : !u.isNew)) doubtful.push(u);
        else if (u.productId && u.isNew) ours.push(u);
        else toCheck.set(u, id);
    }
    const tag = connection.scopeId && `${SOURCE_TAG_PREFIX}${connection.scopeId}`;
    const same = (a, b) => String(a ?? '').trim() === String(b ?? '').trim();
    const entries = [...toCheck];
    for (let i = 0; i < entries.length; i += 5) {
        const chunk = entries.slice(i, i + 5);
        try {
            const data = await graphqlRequest(connection.shopDomain, token, PRODUCT_MARKS_QUERY, { ids: chunk.map(([, id]) => id) });
            const byId = new Map((data?.nodes || []).filter(Boolean).map((n) => [n.id, n]));
            for (const [u, id] of chunk) {
                const live = byId.get(id);
                if (!live) continue; // deleted just now
                const skus = new Set(u.variants.map((v) => v.sku));
                const tagged = !!tag && (live.tags || []).includes(tag);
                const made = () => same(live.title, u.title) && (!u.vendor || same(live.vendor, u.vendor))
                    && live.variantsCount?.count === skus.size && live.variants.nodes.every((v) => skus.has(v.sku))
                    && new Date(live.createdAt).getTime() >= u.attemptedAt - CLOCK_SKEW_MS;
                (tagged && (u.productId || made()) ? ours : doubtful).push(u);
            }
        } catch (e) {
            errors.push({ error: `Could not check the listings of an interrupted run: ${e.message}` });
        }
    }
    return { ours, doubtful };
}

/** Publishes the portal's own listings of a lost run that never got to a channel to the chosen ones. */
async function publishUnfinished({ connection, token, ours, matchInfoBySku, errors }) {
    const publicationIds = connection.config?.publicationIds || [];
    if (!publicationIds.length) return;
    const shop = connection.shopDomain;
    const productOf = new Map(ours.filter((u) => u.isNew && !u.published).map((u) => [
        u.parentCode, u.variants.map((v) => matchInfoBySku.get(v.sku)?.shopifyProductId).find(Boolean)
    ]));
    if (!productOf.size) return;
    try {
        const live = await fetchLivePublications(shop, token, [...productOf.values()]);
        for (const [parentCode, productId] of productOf) {
            if (live.get(productId)?.length !== 0) continue;
            const ue = await publishToPublications(shop, token, productId, publicationIds);
            if (ue.length) errors.push({ parentCode, error: `publish: ${ue.map((e) => e.message).join('; ')}` });
        }
    } catch (e) {
        errors.push({ error: `publish: ${e.message}` });
    }
}

/** Sets available quantity for ONE already-stocked inventory item (single inventorySetQuantities). */
async function setInventoryOne(shop, token, item, locationId) {
    const input = {
        name: 'available',
        reason: 'correction',
        referenceDocumentUri: `${PORTAL_APP_NS}/SyncJob/activate-fallback`,
        quantities: [{ inventoryItemId: item.shopifyInventoryItemId, locationId, quantity: item.quantity, changeFromQuantity: null }]
    };
    const data = await graphqlRequest(shop, token, INVENTORY_SET_MUTATION, { input, idempotencyKey: crypto.randomUUID() });
    const ue = data?.inventorySetQuantities?.userErrors || [];
    return ue.length ? { ok: false, error: ue.map((e) => e.message).join('; ') } : { ok: true, error: null };
}

/**
 * Activates one inventory item at the connection's location and sets its available quantity.
 * Used for items not yet stocked at that location (first sync, or after a location change).
 *
 * If the item turns out to be ALREADY active at the location, `inventoryActivate` rejects with
 * "Not allowed to set available quantity when the item is already active" — in that case we
 * fall back to `inventorySetQuantities` (the right call for an active item). Never throws.
 */
async function activateInventory(shop, token, item, locationId) {
    try {
        const data = await graphqlRequest(shop, token, INVENTORY_ACTIVATE_MUTATION, {
            inventoryItemId: item.shopifyInventoryItemId,
            locationId,
            available: item.quantity,
            idempotencyKey: crypto.randomUUID()
        });
        const ue = data?.inventoryActivate?.userErrors || [];
        if (!ue.length) return { ok: true, error: null };
        const msg = ue.map((e) => e.message).join('; ');
        if (/already active/i.test(msg)) return await setInventoryOne(shop, token, item, locationId);
        return { ok: false, error: msg };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

/**
 * Makes every item this run touched fulfillable from EVERY active location in the store.
 *
 * Without this an item is stocked only at its source's location, and Shopify refuses to fulfil it
 * anywhere else — "Location doesn't fulfill this variant" on the order, with no way to pick that
 * location. Activating the inventory item elsewhere at quantity 0 fixes fulfilment WITHOUT
 * spreading stock: the real number is still only ever written at the source's own location.
 *
 * Cost control — a map row remembers the location set it was last spread over
 * (`allLocationsKey`), so a steady-state run makes no calls at all. Adding a location in Shopify
 * changes the key and the next run picks it up. Rows with a stale key get ONE batched levels
 * lookup, and only genuinely missing locations are toggled (activating an already-active one is a
 * userError that would reject the whole call). Never throws — failures are reported and retried
 * next run, since the key is only written on success.
 */
async function stockAtAllLocations({ shop, token, connectionId, items, allLocationIds, locationCount, existingMap, counts, errors }) {
    // Nothing to spread in a single-location store (the common case) — skip entirely.
    if (allLocationIds.length < 2 || !items.length) return;
    const key = sha1([...allLocationIds].sort().join('|'));

    // Skip items already spread over exactly this location set; dedupe by inventory item.
    const byItemId = new Map();
    for (const it of items) {
        if (!it.shopifyInventoryItemId) continue;
        if (existingMap.get(it.sku)?.allLocationsKey === key) continue;
        if (!byItemId.has(it.shopifyInventoryItemId)) byItemId.set(it.shopifyInventoryItemId, it);
    }
    if (!byItemId.size) return;

    const backlog = [...byItemId.values()];
    const pending = backlog.slice(0, MAX_SPREAD_PER_RUN);
    if (backlog.length > pending.length) {
        console.log(`[shopify] ${backlog.length - pending.length} item(s) still to spread across locations — continuing next run (${shop})`);
    }

    // Which locations each item already stocks (batched, sized to stay under the query-cost cap).
    const { first, itemsPerQuery } = levelsPlan(Math.max(locationCount || 0, allLocationIds.length));
    const LOCATIONS_QUERY = inventoryItemLocationsQuery(first);
    const activeByItemId = new Map();
    const lookups = chunk(pending, itemsPerQuery);
    let lookupError = null; // reported once, not once per batch
    await queue.mapWithConcurrency(lookups, async (batch) => {
        try {
            const data = await graphqlRequest(shop, token, LOCATIONS_QUERY, {
                ids: batch.map((it) => it.shopifyInventoryItemId)
            });
            for (const node of data?.nodes || []) {
                if (!node?.id) continue;
                const locs = (node.inventoryLevels?.nodes || []).map((l) => l.location?.id).filter(Boolean);
                activeByItemId.set(node.id, new Set(locs));
            }
        } catch (e) {
            lookupError = lookupError || e.message;
        }
    });
    if (lookupError) errors.push({ error: `stock locations lookup: ${lookupError}` });

    const done = [];
    // A location that simply refuses activation would otherwise report once per SKU, every run —
    // enough to bury the run's real errors. Report a sample, then one summary line.
    const MAX_REPORTED = 10;
    let failed = 0;
    const report = (it, msg) => {
        failed += 1;
        if (failed <= MAX_REPORTED) errors.push({ sku: it.sku, parentCode: it.parentCode, error: `stock at all locations: ${msg}` });
    };
    await queue.mapWithConcurrency(pending, async (it) => {
        // No entry → the lookup failed or the item is gone. Leave the key stale so the next run
        // retries rather than recording a spread that never happened.
        const active = activeByItemId.get(it.shopifyInventoryItemId);
        if (!active) return;
        const missing = allLocationIds.filter((id) => !active.has(id));
        if (!missing.length) { done.push({ sku: it.sku, allLocationsKey: key }); return; }
        try {
            const data = await graphqlRequest(shop, token, INVENTORY_BULK_ACTIVATE_MUTATION, {
                inventoryItemId: it.shopifyInventoryItemId,
                inventoryItemUpdates: missing.map((locationId) => ({ locationId, activate: true }))
            });
            const ue = data?.inventoryBulkToggleActivation?.userErrors || [];
            if (ue.length) {
                const msg = ue.map((e) => e.message).join('; ');
                // The product was deleted in the store — the stale handler elsewhere cleans it up.
                if (!isStaleError(msg)) report(it, msg);
                return;
            }
            counts.locationsActivated += missing.length;
            done.push({ sku: it.sku, allLocationsKey: key });
        } catch (e) {
            report(it, e.message);
        }
    });
    if (failed > MAX_REPORTED) {
        errors.push({ error: `stock at all locations: ${failed - MAX_REPORTED} further item(s) failed the same way` });
    }

    if (done.length) await productMap.bulkSetHashes(connectionId, done);
}

/** The variant's own `size`, trimmed — '' when it carries none. */
const deriveSize = (v) => (v.size != null ? String(v.size).trim() : '');

/**
 * Option1 value for a variant with no sibling context: `size`, else the SKU. Only a last resort —
 * {@link resolveOptionValues} derives a proper label from the variant NAME first (see there).
 */
const deriveOptionValue = (v) => deriveSize(v) || v.code || '';

/** Longest common prefix of a list of strings. */
const _lcp = (arr) => {
    if (!arr.length) return '';
    let p = arr[0];
    for (const s of arr) {
        let i = 0;
        while (i < p.length && i < s.length && p[i] === s[i]) i++;
        p = p.slice(0, i);
        if (!p) break;
    }
    return p;
};

/** Longest common suffix of a list of strings. */
const _lcs = (arr) => {
    if (!arr.length) return '';
    let p = arr[0];
    for (const s of arr) {
        let i = 0;
        while (i < p.length && i < s.length && p[p.length - 1 - i] === s[s.length - 1 - i]) i++;
        p = i ? p.slice(p.length - i) : '';
        if (!p) break;
    }
    return p;
};

/** Trims surrounding separators/whitespace so " - GBM" → "GBM", "(no fins)" → "no fins". */
const _cleanLabel = (s) =>
    s.replace(/\s+/g, ' ').trim().replace(/^[\s\-–—:|/(),.]+/, '').replace(/[\s\-–—:|/(),.]+$/, '').trim();

/** Characters that mark a word boundary inside a product name. */
const SEP_RE = /[\s\-–—:|/(),._]/;

/**
 * Shrinks a common prefix back to the nearest word boundary so it never cuts a token in half:
 * for "…T-Wave 72 l" / "…T-Wave 75 l" the raw prefix ends at "7" → trimmed to "…T-Wave ", so the
 * labels come out "72 l" / "75 l" rather than "2 l" / "5 l". A prefix that already ends on a
 * boundary — or that every name continues with one — is kept as is.
 */
function trimPrefixToBoundary(pre, names) {
    if (!pre) return '';
    if (SEP_RE.test(pre[pre.length - 1])) return pre;
    if (names.every((n) => n.length <= pre.length || SEP_RE.test(n[pre.length]))) return pre;
    for (let i = pre.length - 1; i >= 0; i--) if (SEP_RE.test(pre[i])) return pre.slice(0, i + 1);
    return '';
}

/**
 * Human label for each variant, taken from what its NAME adds to the family: the parent name and
 * the siblings' shared prefix are stripped, so "Patrik Foil Front Wing 500 cm2" → "500 cm2".
 * Used as the Option1 value for variants that carry no `size` (foil wings, parts, accessories) —
 * without it they'd be listed under their SKU. Only the PREFIX is stripped: the tail usually
 * carries the unit ("cm2", "l"), which belongs in the option value.
 *
 * The parent name joins the prefix computation so a product with a SINGLE sizeless variant still
 * sheds the family name (nothing differs between siblings there).
 */
function variantLabelsFromNames(names, parentName = '') {
    const clean = names.map((n) => (n || '').trim());
    const parent = (parentName || '').trim();
    const pre = trimPrefixToBoundary(_lcp(parent ? [...clean, parent] : clean), clean);
    return clean.map((n) => _cleanLabel(n.slice(pre.length)));
}

/**
 * For a group of variant names that share a size, returns the part of each name that
 * actually differs — i.e. each name with the group's common prefix and suffix removed.
 * `["Patrik T-Wave 72 l", "Patrik T-Wave 72 l - GBM"]` → `["", " - GBM"]`.
 */
function diffLabels(names) {
    const pre = _lcp(names);
    const mids = names.map((n) => n.slice(pre.length));
    const suf = _lcs(mids);
    return mids.map((m) => (suf ? m.slice(0, m.length - suf.length) : m));
}

/**
 * Resolves the Option1 value of every variant of one product.
 *
 * Value per variant: its `size` → the part its NAME adds to the family
 * ({@link variantLabelsFromNames}, e.g. "500 cm2") → its SKU. The name step matters for whole
 * families that carry no size at all (foil wings, masts, spare parts): without it the store's
 * size dropdown lists raw SKUs ("P06210004050").
 *
 * Then the collision pass: Shopify rejects two variants of the same product that share an
 * Option1 value ("The variant '68' already exists"). When several variants resolve to the same
 * value, it appends whatever part of the name differs across the colliding ones — `72` /
 * `72 GBM` for "Patrik T-Wave 72 l" vs "…72 l - GBM". When the names are identical too (nothing
 * meaningful to a customer), it falls back to a plain positional counter — `68`, `68 (2)`.
 *
 * @param {Array} toCreate - the variants that need a value (a subset of `allVariants`)
 * @param {Function} skuOf - variant → SKU
 * @param {Array} [allVariants] - the parent's FULL variant list; labels are derived across it so a
 *   variant added to an existing product is named like the siblings already in the store
 * @param {string} [parentName] - the parent's product name, stripped from the labels
 * @returns {Map<string,string>} sku → Option1 value. Callers skip no-variant products (their
 *   single 'Default Title' can't collide).
 */
function resolveOptionValues(toCreate, skuOf, allVariants = toCreate, parentName = '') {
    const labels = variantLabelsFromNames(allVariants.map((v) => v.product_name), parentName);
    const labelBySku = new Map(allVariants.map((v, i) => [skuOf(v), labels[i]]));
    const valueOf = (v) => deriveSize(v) || labelBySku.get(skuOf(v)) || v.code || '';

    const groups = new Map(); // value -> [{ sku, name }]
    for (const v of toCreate) {
        const value = valueOf(v);
        if (!groups.has(value)) groups.set(value, []);
        groups.get(value).push({ sku: skuOf(v), name: (v.product_name || '').trim() });
    }
    const result = new Map();
    const used = new Set(); // product-wide, so a disambiguated value never collides with another
    for (const [value, group] of groups) {
        if (group.length === 1) { result.set(group[0].sku, value); used.add(value); continue; }
        const labels = diffLabels(group.map((g) => g.name)).map(_cleanLabel);
        group.forEach((g, i) => {
            const base = labels[i] ? `${value} ${labels[i]}` : value;
            let cand = base, n = 1;
            while (used.has(cand)) { n++; cand = `${base} (${n})`; }
            used.add(cand);
            result.set(g.sku, cand);
        });
    }
    return result;
}

/** Final Option1 value for a variant being created — disambiguated via {@link resolveOptionValues}. */
const optionValueFor = (plan, v) =>
    plan.isNoVariant ? 'Default Title' : (plan.optionValueBySku.get(plan.skuOf(v)) || deriveOptionValue(v));

/**
 * Builds a `ProductVariantsBulkInput` for a to-be-created variant: SKU + barcode + resolved
 * price + the Option1 value, and the starting inventory at the connection's location
 * (`inventoryQuantities` both activates the item at that location and sets the quantity, so
 * the freshly-created variant doesn't need a separate inventory push).
 */
function buildCreateVariantInput(plan, v, locationId, priceOpts, nowMs, variantOptionName = 'Size') {
    const sku = plan.skuOf(v);
    const { price, compareAtPrice } = resolveCreatePrices(v, priceOpts, nowMs);
    const optionName = plan.isNoVariant ? 'Title' : variantOptionName;
    const optionValue = optionValueFor(plan, v);
    const vin = {
        optionValues: [{ name: optionValue, optionName }],
        price,
        barcode: v.ean_code || null,
        inventoryItem: { sku, tracked: true },
        inventoryQuantities: [{ locationId, availableQuantity: v.stock_amount || 0 }]
    };
    if (compareAtPrice) vin.compareAtPrice = compareAtPrice;
    return vin;
}

/**
 * Builds the `ProductSetInput` for creating a new product with its variants AND per-variant
 * images linked (design §3.5). Each variant's own image becomes its variant image; the parent
 * gallery + all variant images form the product files. price/barcode/sku/inventory set inline.
 */
function buildProductSetInput(plan, exportConfig, locationId, priceOpts, nowMs, wantTags = true, variantOptionName = 'Size', titlePrefix = '', review = null, scopeId = null) {
    const product = plan.product;
    const parentImages = [...new Set(product.images || [])].filter(Boolean);
    const variantImageUrls = [];

    const variants = plan.toCreate.map((v) => {
        const sku = plan.skuOf(v);
        const { price, compareAtPrice } = resolveCreatePrices(v, priceOpts, nowMs);
        const optionName = plan.isNoVariant ? 'Title' : variantOptionName;
        const optionValue = optionValueFor(plan, v);
        const vImg = (v.images && v.images[0]) || null;
        if (vImg) variantImageUrls.push(vImg);
        const vin = {
            optionValues: [{ optionName, name: optionValue }],
            price,
            barcode: v.ean_code || null,
            inventoryItem: { sku, tracked: true },
            inventoryQuantities: [{ locationId, name: 'available', quantity: v.stock_amount || 0 }]
        };
        if (compareAtPrice) vin.compareAtPrice = compareAtPrice;
        // A variant file must ALSO appear in the product files list (Shopify requirement).
        // alt = the source URL so we can reliably tell later which media is which (Shopify
        // rehosts images on its CDN, so the URL is otherwise unrecoverable).
        if (vImg) vin.file = { originalSource: toFetchableUrl(vImg), contentType: 'IMAGE', alt: vImg };
        return vin;
    });

    const allFiles = [...new Set([...parentImages, ...variantImageUrls])].filter(Boolean)
        .map((url) => ({ originalSource: toFetchableUrl(url), contentType: 'IMAGE', alt: url }));

    const input = {
        title: applyTitlePrefix(product.product_name || product.code || 'Untitled', titlePrefix, product, exportConfig),
        descriptionHtml: product.detailed_description || product.short_description || '',
        vendor: productVendor(product),
        productType: product.categories?.[0] || '',
        // Under review the product is born a draft — published to its channels but shown on none
        // until a person approves it. This is the ONLY place the portal writes `status`.
        status: review ? 'DRAFT' : 'ACTIVE',
        tags: [
            ...(wantTags ? (resolveTagsArray(product, exportConfig) || []) : []),
            ...(review ? reviewTags(review.scopeId) : sourceTags(scopeId))
        ],
        variants
    };
    // productSet requires productOptions whenever variants are provided (even the single
    // default variant of a no-variant product → Title / Default Title).
    input.productOptions = plan.isNoVariant
        ? [{ name: 'Title', values: [{ name: 'Default Title' }] }]
        // Values must match each variant's (disambiguated) optionValue exactly, or productSet rejects it.
        : [{ name: variantOptionName, values: [...new Set(variants.map((vin) => vin.optionValues[0].name).filter(Boolean))].map((name) => ({ name })) }];
    if (allFiles.length) input.files = allFiles;
    return input;
}

/** Maps the variants returned by a bulk-create back to `shopify_product_map` rows (by SKU). */
function createdRowsFromNodes(plan, productId, nodes, priceOpts, nowMs) {
    const bySku = new Map((nodes || []).map((n) => [n.sku, n]));
    const trackCompareAt = !!priceOpts && wantedFields(priceOpts).wantC;
    return plan.toCreate
        .map((v) => {
            const sku = plan.skuOf(v);
            const node = bySku.get(sku);
            if (!node) return null;
            return {
                parentCode: plan.product.code,
                variantCode: plan.isNoVariant ? null : (v.code || null),
                sku,
                barcode: v.ean_code || null,
                shopifyProductId: productId,
                shopifyVariantId: node.id,
                shopifyInventoryItemId: node.inventoryItem?.id || null,
                // What the variant was born with, so a later run can tell the portal's own
                // compare-at from a sale the merchant added (see the existing-sale policy).
                lastCompareAt: trackCompareAt ? resolveCreatePrices(v, priceOpts, nowMs).compareAtPrice : undefined
            };
        })
        .filter(Boolean);
}

/**
 * Phase B — creates listings for unmatched products (those genuinely not in the store) when
 * `syncNewProducts` is on and ownership isn't stock-only. Two paths:
 *   - parent has NO existing Shopify product → `productCreate` (+ options) then
 *     `productVariantsBulkCreate` with REMOVE_STANDALONE_VARIANT.
 *   - parent already exists (some variants matched) → `productVariantsBulkCreate` adds only the
 *     missing variants to that product (no duplicate product).
 * Title/description/tags/price/barcode/SKU and starting inventory are all set on creation.
 *
 * Returns the new `shopify_product_map` rows (caller upserts them). Created SKUs are removed
 * from the `unmatched` report. Mutates `counts` and appends to `errors`.
 */
async function pushNewProducts({ connection, token, scopedProducts, unmatched, matchInfoBySku, exportConfig, locationId, counts, errors }) {
    const cfg = connection.config || {};
    const shop = connection.shopDomain;
    const priceOpts = resolvePriceOpts(cfg);
    const publicationIds = cfg.publicationIds || []; // sales channels to publish new products to
    const wantTags = cfg.syncTags !== false; // tags on newly-created products (own toggle)
    // Option1 name for created variants: per-source override → the export's own Variant Option
    // setting (Patrik sources) → 'Size'. Own-source feeds have no export config, so they go
    // override → 'Size'. Existing Shopify products keep whatever option name they already have.
    const variantOptionName = (cfg.variantOptionName || '').trim()
        || (exportConfig?.option1Name || '').trim()
        || 'Size';
    // Per-source title prefix (e.g. "WINDSURF -") applied to every product this source creates.
    const titlePrefix = cfg.titlePrefix || '';
    // Review before publish: new products wait as tagged drafts. A variant added to a product
    // that already exists is not held — it goes live with its product.
    const review = cfg.reviewNewProducts ? { scopeId: connection.scopeId || null } : null;
    const nowMs = Date.now();

    // Only create SKUs that truly aren't in the store — never duplicates / ambiguous / untracked.
    const creatable = new Set(unmatched.filter((u) => u.reason === 'No SKU / barcode match in store').map((u) => u.sku));
    if (!creatable.size) return [];

    let plans = [];
    for (const product of scopedProducts) {
        const variants = product.child_products || [];
        const isNoVariant = variants.length === 0;
        const variantList = isNoVariant ? [product] : variants;
        const skuOf = (v) => (isNoVariant ? product.code : v.code) || '';
        const toCreate = variantList.filter((v) => creatable.has(skuOf(v)));
        if (!toCreate.length) continue;
        // If any sibling variant is already mapped, the Shopify product exists — add to it.
        let existingProductId = null;
        for (const v of variantList) {
            const info = matchInfoBySku.get(skuOf(v));
            if (info?.shopifyProductId) { existingProductId = info.shopifyProductId; break; }
        }
        // Option1 values (size → name label → SKU), disambiguated across the parent's FULL variant
        // list so a variant added to an existing product matches its siblings' naming.
        const optionValueBySku = isNoVariant
            ? new Map()
            : resolveOptionValues(toCreate, skuOf, variantList, product.product_name);
        plans.push({ product, isNoVariant, variantList, toCreate, existingProductId, skuOf, optionValueBySku });
    }
    if (!plans.length) return [];
    for (const plan of plans) {
        if (plan.existingProductId) continue;
        try {
            plan.input = buildProductSetInput(plan, exportConfig, locationId, priceOpts, nowMs, wantTags, variantOptionName, titlePrefix, review, connection.scopeId || null);
        } catch (e) {
            plan.failed = true;
            errors.push({ parentCode: plan.product.code, error: `create: ${e.message}` });
        }
    }
    plans = plans.filter((plan) => !plan.failed);
    if (!plans.length) return [];

    // Written down first: if this run is lost before its listings are complete, the next one finishes them.
    const tracked = wantedFields(priceOpts).wantC;
    await productMap.saveUnfinished(connection._id, connection.scopeId, plans.map((plan) => ({
        parentCode: plan.product.code,
        isNew: !plan.existingProductId,
        attemptedAt: nowMs,
        ...(plan.input ? { title: plan.input.title, vendor: plan.input.vendor } : {}),
        variants: plan.toCreate.map((v) => ({
            sku: plan.skuOf(v), ...(tracked ? { compareAt: resolveCreatePrices(v, priceOpts, nowMs).compareAtPrice } : {})
        }))
    })));

    const created = [];
    const createdSkus = new Set();
    const refused = [];
    /** Shopify looked at it and said no, so there is nothing to finish. */
    const refuse = (plan, userErrors) => {
        refused.push(plan.product.code);
        throw new Error(userErrors.map((e) => e.message).join('; '));
    };

    let lost = null; // the database failed: start nothing more, and end the run
    const record = async (run) => { try { await run(); } catch (e) { lost ??= e; } };

    await queue.mapWithConcurrency(plans, async (plan) => {
        if (lost) return;
        const parentCode = plan.product.code;
        let productId;
        let variantNodes;
        try {
            if (!plan.existingProductId) {
                // New product → productSet (links each variant's own image to the variant).
                const data = await graphqlRequest(shop, token, PRODUCT_SET_MUTATION, { input: plan.input, synchronous: true });
                const ue = data?.productSet?.userErrors || [];
                if (ue.length) refuse(plan, ue);
                productId = data.productSet.product.id;
                variantNodes = data.productSet.product.variants.nodes;
            } else {
                // Parent already exists → add only the missing variants (no whole-product reset).
                const variantInputs = plan.toCreate.map((v) =>
                    buildCreateVariantInput(plan, v, locationId, priceOpts, nowMs, variantOptionName));
                const vData = await graphqlRequest(shop, token, VARIANTS_BULK_CREATE_MUTATION, { productId: plan.existingProductId, variants: variantInputs, strategy: 'DEFAULT' });
                const vue = vData?.productVariantsBulkCreate?.userErrors || [];
                if (vue.length) refuse(plan, vue);
                productId = plan.existingProductId;
                variantNodes = vData.productVariantsBulkCreate.productVariants;
            }
        } catch (e) {
            errors.push({ parentCode, error: `create: ${e.message}` });
            return;
        }

        const rows = createdRowsFromNodes(plan, productId, variantNodes, priceOpts, nowMs);
        for (const r of rows) { created.push(r); createdSkus.add(r.sku); }
        if (rows.length) {
            counts.createdVariants += rows.length;
            if (!plan.existingProductId) {
                counts.createdProducts += 1;
                if (review) counts.createdForReview = (counts.createdForReview || 0) + 1;
            }
        }
        // Remembered at once, one listing at a time: the id is the proof that this listing is ours, and
        // the rows let the next run see when the merchant has deleted it.
        await record(async () => {
            if (rows.length) await productMap.bulkUpsertMatches(connection._id, shop, rows);
            await productMap.updateUnfinished(connection._id, connection.scopeId, parentCode, { productId });
        });
        if (lost) return;

        // Publish the freshly-created product to the chosen sales channels (Online Store,
        // POS, …) so it's actually visible. Only for products we created here.
        if (!plan.existingProductId && publicationIds.length) {
            try {
                const pue = await publishToPublications(shop, token, productId, publicationIds);
                if (pue.length) errors.push({ parentCode, error: `publish: ${pue.map((e) => e.message).join('; ')}` });
            } catch (e) {
                errors.push({ parentCode, error: `create: ${e.message}` });
                return;
            }
            // From here on the channels are the merchant's: a listing he takes off stays off.
            await record(() => productMap.updateUnfinished(connection._id, connection.scopeId, parentCode, { published: true }));
        }
    });
    if (lost) throw lost;

    // Otherwise a listing the merchant makes later would be taken for ours.
    if (refused.length) await productMap.clearUnfinished(connection._id, connection.scopeId, refused);

    // Created SKUs are no longer "needs attention".
    if (createdSkus.size) {
        for (let i = unmatched.length - 1; i >= 0; i--) {
            if (createdSkus.has(unmatched[i].sku)) unmatched.splice(i, 1);
        }
    }
    return created;
}

/**
 * Resolves the connection's push targets — one per scope, each with its OWN Shopify location.
 *
 * A connection can push several sources to the SAME store at DIFFERENT locations (e.g. Patrik at
 * the main warehouse, a Point-7 feed at a brand location). That's modelled as `config.scopes[]`,
 * each `{ type, exportConfigId|feedId, locationId }`. Back-compat: a legacy single `config.scope`
 * (or bare `config.exportConfigId`) becomes one scope at the connection-level `shopifyLocationId`.
 *
 * @returns {Array<{ type:string, exportConfigId?:string, feedId?:string, locationId:string|null }>}
 */
function getScopeList(connection, { scopeIds = null, includeDisabled = false } = {}) {
    const cfg = connection.config || {};
    if (Array.isArray(cfg.scopes) && cfg.scopes.length) {
        // Preserve the whole scope (it carries its own per-source push config), only defaulting
        // the location to the connection-level one when the scope doesn't set its own.
        // A scope switched off (Sources API `enabled: false`) does not run; a run asked for
        // specific scope ids runs those alone.
        return cfg.scopes
            .filter((s) => s && (includeDisabled || s.enabled !== false))
            .filter((s) => !scopeIds || scopeIds.includes(s.id))
            .map((s) => ({ ...s, locationId: s.locationId || connection.shopifyLocationId || null }));
    }
    const single = cfg.scope
        ?? (cfg.exportConfigId ? { type: 'export_config', exportConfigId: cfg.exportConfigId } : null);
    return single ? [{ ...single, locationId: connection.shopifyLocationId || null }] : [];
}

/** Short human label for a scope, for error messages. */
function scopeLabel(sc) {
    return sc.type === 'own_source' ? `feed ${sc.feedId}` : `export ${sc.exportConfigId}`;
}

/** Per-source push settings (design: each source is configured independently). */
const SCOPE_CONFIG_KEYS = [
    'ownership', 'syncStock', 'syncNewProducts', 'syncPrices', 'syncDescriptions', 'syncImages',
    'syncTags', 'priceVatMode', 'futureDatedGuard', 'pricelistPriority', 'priceFactor', 'priceRounding',
    'compareAtPricelist', 'priceFields', 'existingSalePolicy',
    'publicationIds', 'variantOptionName', 'titlePrefix', 'reviewNewProducts'
];

/**
 * Resolves the EFFECTIVE push config for one scope. Each source configures its own ownership /
 * what-to-sync / pricing / channels; a value the scope doesn't set falls back to the
 * connection-level config (so legacy single-scope connections keep working unchanged).
 */
function resolveScopeConfig(connection, scope) {
    const base = connection.config || {};
    const out = {};
    for (const k of SCOPE_CONFIG_KEYS) {
        out[k] = scope[k] !== undefined ? scope[k] : base[k];
    }
    return out;
}

/**
 * Runs the full push pipeline (match → create → stock → content/price → images/publish) for ONE
 * scope target at ONE location. Connection-wide state (the product map, the run job, the
 * accumulating counts/errors/unmatched/staleSkus) is passed in and mutated, so several scopes in
 * one run share one map read, one job, and one set of counts. SKUs are disjoint across scopes
 * (Patrik SKUs vs feed SKUs), so each scope only touches its own rows.
 *
 * `unfinished` are listings an earlier run of this scope was creating when it was lost. The store may
 * have them although nothing is known about it here; what is still missing of those that are provably
 * the portal's own ({@link sortUnfinished}) is done now.
 */
async function runScopeTarget({ connection, token, job, scopedProducts, items, locationId, exportConfig, existingMap, counts, errors, unmatched, staleSkus, allLocationIds = [], locationCount = 0, unfinished = [] }) {
        const unmapped = items.filter((it) => !existingMap.has(it.sku));

        const newMatches = [];
        if (unmapped.length) {
            const matchResult = await matchVariants(
                connection.shopDomain,
                token,
                unmapped.map((it) => ({ sku: it.sku, barcode: it.barcode }))
            );
            const itemBySku = new Map(unmapped.map((it) => [it.sku, it]));
            for (const [sku, res] of matchResult) {
                const it = itemBySku.get(sku);
                const inventoryItemId = res.node?.inventoryItem?.id;
                if (res.node && inventoryItemId) {
                    newMatches.push({
                        parentCode: it.parentCode,
                        variantCode: it.variantCode,
                        sku,
                        barcode: it.barcode,
                        shopifyProductId: res.node.product?.id,
                        shopifyVariantId: res.node.id,
                        shopifyInventoryItemId: inventoryItemId
                    });
                } else {
                    unmatched.push({
                        sku,
                        parentCode: it.parentCode,
                        // A variant with no inventory item isn't inventory-tracked in Shopify —
                        // there's nothing to set quantity on until the merchant enables tracking.
                        reason: res.node
                            ? 'Variant is not inventory-tracked in Shopify'
                            : res.reason || 'No SKU / barcode match in store',
                        tone: res.node ? 'amber' : 'red'
                    });
                }
            }
            if (newMatches.length) {
                await productMap.bulkUpsertMatches(connection._id, connection.shopDomain, newMatches);
            }
        }

        // Resolve the inventory item id for every matchable item (stored map ∪ fresh matches).
        // Tombstoned rows (handoff products deleted in store) are skipped — their Shopify ids are
        // dead and we don't push to or recreate them until the partner asks.
        const inventoryItemBySku = new Map();
        for (const [sku, row] of existingMap) {
            if (row.state === 'deleted_in_store') continue;
            inventoryItemBySku.set(sku, row.shopifyInventoryItemId);
        }
        for (const m of newMatches) inventoryItemBySku.set(m.sku, m.shopifyInventoryItemId);

        const pushable = items
            .filter((it) => inventoryItemBySku.get(it.sku))
            .map((it) => ({ ...it, shopifyInventoryItemId: inventoryItemBySku.get(it.sku) }));
        // Accumulate across scopes (this fn runs once per scope target in a multi-source run).
        counts.matched += pushable.length;
        counts.unmatched = unmatched.length;

        // sku → Shopify ids for matched variants (stored ∪ freshly matched). Shared by Phase B
        // (detect a parent's existing product) and Phase C (price/content targets).
        const matchInfoBySku = new Map();
        for (const [sku, row] of existingMap) {
            if (row.state === 'deleted_in_store') continue; // tombstoned — dead ids, skip
            matchInfoBySku.set(sku, { shopifyVariantId: row.shopifyVariantId, shopifyProductId: row.shopifyProductId });
        }
        for (const m of newMatches) {
            matchInfoBySku.set(m.sku, { shopifyVariantId: m.shopifyVariantId, shopifyProductId: m.shopifyProductId });
        }

        // Parent codes created in THIS run — in create_then_handoff, images are pushed only for
        // these (creation-time), never for products that already existed.
        const createdParentCodes = new Set();
        const inStore = (u) => u.variants.some((v) => matchInfoBySku.has(v.sku));
        // In stock_only the listing is the merchant's, whoever made it.
        const { ours, doubtful } = connection.config?.ownership === 'stock_only'
            ? { ours: [], doubtful: unfinished.filter(inStore) }
            : await sortUnfinished({ connection, token, unfinished, matchInfoBySku, errors });
        for (const u of ours) createdParentCodes.add(u.parentCode);
        // A listing the portal made has the compare-at it was made with, not a merchant's sale.
        const matchBySku = new Map(newMatches.map((m) => [m.sku, m]));
        const made = ours.flatMap((u) => u.variants)
            .map((v) => ({ ...(existingMap.get(v.sku) ?? matchBySku.get(v.sku)), before: existingMap.get(v.sku)?.lastCompareAt, lastCompareAt: v.compareAt }))
            .filter((row) => row.sku && row.before === undefined && row.lastCompareAt !== undefined);
        if (made.length) {
            await productMap.bulkSetHashes(connection._id, made);
            for (const { before, ...row } of made) existingMap.set(row.sku, row);
        }
        // portal_authoritative manages every matched listing anyway, below.
        if (connection.config?.ownership !== 'portal_authoritative') {
            await publishUnfinished({ connection, token, ours, matchInfoBySku, errors });
            for (const { parentCode } of doubtful) {
                errors.push({
                    parentCode,
                    error: 'An earlier run was interrupted while it created this listing. '
                        + (connection.config?.ownership === 'stock_only' ? 'The source now only syncs stock, so the listing was left as it is.' : 'The listing in the store may be your own, so it was left as it is.')
                        + ' Check its pictures and sales channels.'
                });
            }
        }
        // Variants created this run — not in `pushable` (they were unmapped when it was built),
        // but they still need spreading across the store's locations.
        const createdItems = [];

        // ── Product create (Phase B) — turn unmatched products into listings. Runs before the
        //    stock push; created variants get their inventory set during creation, so they're
        //    not in this run's stock batch (future runs maintain them as matched).
        //    create_then_handoff ALWAYS creates (it's the mode's whole purpose), so an unmatched
        //    product becomes a new listing rather than a "needs attention" item — regardless of
        //    the New-products toggle. Other modes honour the toggle. ────────────────────────────
        const wantCreate = connection.config?.ownership === 'create_then_handoff'
            || (connection.config?.syncNewProducts && connection.config?.ownership !== 'stock_only');
        if (wantCreate) {
            const createdRows = await pushNewProducts({
                connection, token, scopedProducts, unmatched, matchInfoBySku, exportConfig, locationId, counts, errors
            });
            if (createdRows.length) {
                // Inventory (at this location), price + content were all set at creation → mark
                // synced and record the stock location so future runs use the fast batched set.
                await productMap.bulkSetState(connection._id, createdRows.map((r) => ({ sku: r.sku, state: 'synced', error: null, stockLocationId: locationId })));
                // Remember the compare-at each variant was created with (merchant-sale detection).
                const withCompareAt = createdRows.filter((r) => r.lastCompareAt !== undefined);
                if (withCompareAt.length) await productMap.bulkSetHashes(connection._id, withCompareAt.map((r) => ({ sku: r.sku, lastCompareAt: r.lastCompareAt })));
                // Make created products visible to the image step so they get their gallery this
                // run too (create doesn't push media).
                for (const r of createdRows) {
                    matchInfoBySku.set(r.sku, { shopifyVariantId: r.shopifyVariantId, shopifyProductId: r.shopifyProductId });
                    createdParentCodes.add(r.parentCode);
                    if (r.shopifyInventoryItemId) createdItems.push(r);
                }
            }
        }

        // ── Stock push (Phase A) — gated on the syncStock toggle (default on). ───────────
        if (connection.config?.syncStock !== false) {
            const stateUpdates = [];
            const recordOutcome = (it, outcome, activated) => {
                if (outcome.ok) {
                    counts.pushed++;
                    const u = { sku: it.sku, state: 'synced', hash: sha1(it.quantity), error: null };
                    // Remember we stocked this item at this location → fast batched set next time.
                    if (activated) u.stockLocationId = locationId;
                    stateUpdates.push(u);
                } else if (isStaleError(outcome.error)) {
                    // Target deleted in Shopify — drop the mapping (re-match next sync).
                    staleSkus.add(it.sku);
                    unmatched.push({ sku: it.sku, parentCode: it.parentCode, reason: 'Removed in Shopify — will re-match next sync', tone: 'amber' });
                } else {
                    counts.failed++;
                    errors.push({ sku: it.sku, parentCode: it.parentCode, error: outcome.error });
                    stateUpdates.push({ sku: it.sku, state: 'error', error: outcome.error });
                }
            };

            // An item already stocked at THIS location can use the fast batched set; one that
            // isn't (new item, or the partner changed the location) must be activated first —
            // inventorySetQuantities silently no-ops on an un-stocked location.
            const stockedHere = [];
            const needActivate = [];
            for (const it of pushable) {
                if (existingMap.get(it.sku)?.stockLocationId === locationId) stockedHere.push(it);
                else needActivate.push(it);
            }

            const batches = chunk(stockedHere, QUANTITIES_PER_CALL);
            const batchOutcomes = await queue.mapWithConcurrency(
                batches,
                (batch) => pushBatch(connection.shopDomain, token, locationId, job._id, batch)
            );
            for (let b = 0; b < batches.length; b++) {
                for (const it of batches[b]) {
                    recordOutcome(it, batchOutcomes[b].get(it.sku) || { ok: false, error: 'No result' }, false);
                }
            }

            const actOutcomes = await queue.mapWithConcurrency(
                needActivate,
                (it) => activateInventory(connection.shopDomain, token, it, locationId)
            );
            needActivate.forEach((it, i) => recordOutcome(it, actOutcomes[i], true));

            if (stateUpdates.length) await productMap.bulkSetState(connection._id, stateUpdates);
        }

        // ── Multi-location fulfilment — activate every synced item at every active location so
        //    Shopify can fulfil it from any of them ("Location doesn't fulfill this variant"
        //    otherwise). Quantities are untouched: only THIS scope's location carries stock.
        //    Covers both freshly-created variants and existing mapped ones, and is skipped for
        //    items whose Shopify target we already know is dead. ────────────────────────────────
        if (connection.config?.stockAllLocations !== false) {
            // Created first — they're the ones a merchant is about to try to fulfil.
            const spreadItems = [...createdItems, ...pushable].filter((it) => !staleSkus.has(it.sku));
            await stockAtAllLocations({
                shop: connection.shopDomain, token, connectionId: connection._id,
                items: spreadItems, allLocationIds, locationCount, existingMap, counts, errors
            });
        }

        // ── Content + price push (Phase C) — for every mode above `stock_only` (design §9).
        //    Operates on matched products. ──
        // Don't re-hit SKUs the stock push already found deleted.
        for (const sku of staleSkus) matchInfoBySku.delete(sku);

        // Price + description updates:
        //   - portal_authoritative → prices AND content/tags (it overwrites managed fields every sync)
        //   - create_then_handoff  → PRICES ONLY (`pricesOnly`), gated on the Prices toggle. A
        //     handed-off listing must never sell at a stale price, so price is maintained like
        //     stock; title/description/tags/option names/channels stay the merchant's.
        const ownership = connection.config?.ownership;
        if (ownership === 'portal_authoritative' || (ownership === 'create_then_handoff' && connection.config?.syncPrices)) {
            await pushPortalAuthoritative({
                connection, token, scopedProducts, matchInfoBySku, existingMap, exportConfig, counts, errors, staleSkus, unmatched,
                pricesOnly: ownership === 'create_then_handoff'
            });
        }
        if (ownership === 'portal_authoritative') {
            // The variant option NAME is a managed field too: rename existing products' Option1
            // when a name is explicitly configured (scope override or the export's setting).
            await pushOptionRenames({
                connection, token, scopedProducts, matchInfoBySku, exportConfig, counts, errors
            });
            // …and so are the option VALUES: variants an older sync named after their SKU (no
            // `size` in the catalogue) get the proper label from the variant name.
            await pushOptionValueRepairs({
                connection, token, scopedProducts, matchInfoBySku, counts, errors
            });
            // Sales channels are a managed field here too: keep existing products in sync with
            // the selected channels (publish/unpublish), not just newly-created ones.
            await pushPublications({
                connection, token, scopedProducts, matchInfoBySku, existingMap, counts, errors
            });
        }

        // Images: in BOTH portal_authoritative and create_then_handoff (images are part of the
        // product the portal stands up), but with different scope:
        //   - create_then_handoff → ONLY products created this run (images belong to the create;
        //     existing products are never re-touched, so a later catalogue image change stays
        //     intact in Shopify — the "handoff").
        //   - portal_authoritative → any matched media-less product (the portal fills images).
        if (connection.config?.syncImages && connection.config?.ownership !== 'stock_only') {
            const imageProducts = connection.config.ownership === 'create_then_handoff'
                ? scopedProducts.filter((p) => createdParentCodes.has(p.code))
                : scopedProducts;
            if (imageProducts.length) {
                await pushImages({
                    connection, token, scopedProducts: imageProducts, matchInfoBySku, existingMap, counts, errors, staleSkus, unmatched,
                    // portal_authoritative re-adds images deleted in Shopify; handoff only fills new products.
                    authoritative: connection.config.ownership === 'portal_authoritative',
                    resumed: new Set(ours.map((u) => u.parentCode))
                });
            }
        }

        const over = [...createdParentCodes, ...doubtful.map((u) => u.parentCode)];
        if (over.length) await productMap.clearUnfinished(connection._id, connection.scopeId, over);
}

/**
 * Executes a sync for a connection across ALL its scope targets. Caller passes the pre-created
 * run (job) so the HTTP layer can return its id immediately; this function fills in the result.
 *
 * Each scope is resolved to its source ({@link buildScope} / {@link buildExternalScope}) and its
 * own location, then run through {@link runScopeTarget}. The product map is read once and the
 * deleted-in-store pre-flight runs once (both are connection-wide); counts/errors/unmatched and
 * the stale-SKU set accumulate across scopes into the single job.
 *
 * @param {Object} connection - raw connection doc
 * @param {Object} job - the `running` job document from {@link syncJobs.startRun}
 * @param {string} token - a valid (refreshed) Admin API access token
 */
async function executeRun(connection, job, token) {
    const counts = { ...syncJobs.EMPTY_COUNTS };
    const unmatched = [];
    const errors = [];
    // Per-source summary recorded on the run (the activity detail shows what ran where, and the
    // run "type" is derived from the ownership mode(s) involved).
    const scopes = [];
    // SKUs whose Shopify target was deleted — their map rows are dropped at the end of the run
    // so the next sync re-matches them instead of pushing to a dead id.
    const staleSkus = new Set();
    // The outcome on the run and on the store. Kept trying for minutes, so a database that is away at
    // the end does not leave a finished run "running". An error here is not the run's.
    let recorded = false;
    const finish = async (status, lastSyncStatus, error) => {
        if (recorded) return;
        recorded = true;
        await repositories.database.keepTrying(async () => {
            await syncJobs.finishRun(job._id, { status, counts, unmatched, errors, scopes, error });
            await connectionService.updateLastSync(connection._id, { lastSyncStatus });
        });
    };

    try {
        const scopeList = getScopeList(connection, { scopeIds: job.scopeIds || null });
        if (!scopeList.length) {
            throw Object.assign(new Error(job.scopeIds ? 'The requested source is not on this connection or is switched off' : 'No "Products to sync" source selected'), { code: 'NO_EXPORT_CONFIG' });
        }

        // The store's owner must be allowed to use every source of this run. One that is not stops the
        // whole run here, before anything is read, categorized or sent: going on without it would look
        // like products that were taken away.
        await assertSourcesAllowed(connection, scopeList);

        // Build each scope target: resolve its source (products + items) and validate its location.
        // A bad scope (no location / missing export config) is recorded and skipped so the OTHER
        // scopes still sync — one misconfigured source can't block the rest.
        const targets = [];
        for (const sc of scopeList) {
            if (!sc.locationId) {
                errors.push({ error: `No Shopify location selected for ${scopeLabel(sc)}` });
                continue;
            }
            try {
                // `exportConfig` is consumed downstream ONLY by tag resolution + the create phase.
                // Own-source products carry pre-resolved tags + vendor, so it stays null for feeds.
                let exportConfig = null;
                let built;
                // Which category set supplies this source's tags. For a Patrik export the scope
                // carries it; for a feed it comes off the feed itself (resolved just below).
                let aiExportId = sc.aiExportId || null;
                if (sc.type === 'own_source') {
                    // WHICH category sets a feed is categorized against is owned by the FEED (it
                    // can maintain several); WHICH ONE of them supplies THIS store's tags is the
                    // scope's choice — see external_integration.md §7.1. Categorize every set the
                    // feed maintains HERE, before the rows are read, since the tags resolved
                    // further down come off them. This is the single choke point every trigger
                    // passes through (manual sync, post-import push, PNV fan-out), and it is
                    // incremental: a feed with nothing new or changed makes no AI call at all.
                    const feed = await ownSource.getSourceByFeedId(sc.feedId);
                    const ai = feed?.aiCategorization;
                    const feedSets = ai?.enabled ? (ai.exportIds || []) : [];
                    for (const setId of feedSets) {
                        const res = await ensureFeedCategorized(sc.feedId, setId);
                        // A categorization failure doesn't abort the sync (stock/prices still go
                        // out), but it MUST be reported: otherwise the run finishes "done" and the
                        // partner just sees tags that never changed, with nothing to explain it.
                        if (res?.error) {
                            errors.push({ error: `AI categorization for ${feed?.brand || sc.feedId}: ${res.error} — tags fall back to the feed's own until this is fixed.` });
                        }
                    }
                    // Honour the scope's pick when the feed still maintains it; otherwise fall back
                    // to the feed's first set (so a source works without extra configuration, and a
                    // set removed on the feed can't leave the store tagging from stale data).
                    aiExportId = feedSets.includes(sc.aiExportId) ? sc.aiExportId : (feedSets[0] || null);
                    built = await buildExternalScope(sc.feedId);
                } else {
                    exportConfig = await getExportConfigById(sc.exportConfigId);
                    if (!exportConfig) {
                        errors.push({ error: `The export configuration for ${scopeLabel(sc)} no longer exists` });
                        continue;
                    }
                    built = await buildScope(exportConfig);
                }
                targets.push({ ...sc, aiExportId, exportConfig, scopedProducts: built.products, items: built.items });
            } catch (e) {
                // Without this source its products would look like nobody's, and a listing the merchant
                // deleted would be forgotten and created again. Send nothing; the next run has it all.
                if (repositories.database.isDatabaseFailure(e)) throw e;
                errors.push({ error: `Could not build ${scopeLabel(sc)}: ${e.message}` });
            }
        }

        counts.inScope = targets.reduce((n, t) => n + t.items.length, 0);

        for (const t of targets) {
            scopes.push({
                // The scope's stable id, so a run can be attributed to a source afterwards.
                ...(t.id ? { id: t.id } : {}),
                type: t.type || 'export_config',
                // Own-source products carry their brand as `vendor`; Patrik scopes name their export.
                source: t.type === 'own_source'
                    ? (t.scopedProducts[0]?.vendor || t.feedId)
                    : (t.exportConfig?.name || 'Export'),
                locationId: t.locationId,
                ownership: resolveScopeConfig(connection, t).ownership || 'stock_only',
                products: t.items.length
            });
        }

        // Every scope was misconfigured — finish as failed with the per-scope errors.
        if (!targets.length) return await finish('failed', 'failed', errors[0]?.error);
        if (counts.inScope === 0) return await finish(errors.length ? 'partial' : 'done', errors.length ? 'failed' : 'done');

        // Authoritative map: only look up SKUs we haven't mapped before (design §7). Read ONCE and
        // shared across scopes (their SKUs are disjoint, so each scope only touches its own rows).
        const existingMap = await productMap.getMapBySku(connection._id);
        const unfinished = await productMap.getUnfinished(connection._id);

        // Per-SKU ownership across all scopes — used by the pre-flight to decide how to treat a
        // product the merchant deleted in Shopify (handoff sources protect the deletion; the rest
        // recreate). Resolved from each scope's effective config.
        const ownershipBySku = new Map();
        for (const t of targets) {
            const own = resolveScopeConfig(connection, t).ownership || 'stock_only';
            for (const it of t.items) ownershipBySku.set(it.sku, own);
        }

        // Handoff products the partner explicitly asked to recreate (via the "Recreate on next
        // sync" action): drop their tombstone rows so they flow back into the normal match → create
        // path THIS run. Done before the existence check so a still-deleted product isn't simply
        // re-tombstoned.
        const recreateSkus = [];
        for (const [sku, row] of existingMap) {
            if (row.state === 'deleted_in_store' && row.recreateRequested) recreateSkus.push(sku);
        }
        if (recreateSkus.length) {
            await productMap.deleteBySkus(connection._id, recreateSkus);
            for (const sku of recreateSkus) existingMap.delete(sku);
            console.log(`[shopify] ${recreateSkus.length} handoff product(s) flagged for recreation (${connection.shopDomain})`);
        }

        // Pre-flight: detect mappings whose Shopify product was DELETED in the store. One bulk
        // existence check up front. What we do with a deletion depends on the source's ownership:
        //   - create_then_handoff → TOMBSTONE the row (state 'deleted_in_store'): the merchant
        //     removed a handed-off listing, so we must NOT recreate it. It's surfaced as a warning
        //     the partner can act on; the push/match phases skip it.
        //   - any other mode → drop the row so the SKU becomes unmapped and is re-created this run
        //     (the original behaviour; portal_authoritative stays authoritative).
        // Already-tombstoned rows are excluded from the check (we know they're gone).
        const mappedProductIds = [...new Set([...existingMap.values()]
            .filter((r) => r.state !== 'deleted_in_store')
            .map((r) => r.shopifyProductId).filter(Boolean))];
        if (mappedProductIds.length) {
            let existing = null;
            try {
                existing = await findExistingIds(connection.shopDomain, token, mappedProductIds);
            } catch (err) {
                // Non-fatal — fall back to reactive stale handling at push time.
                console.error('[shopify] pre-flight existence check failed:', err.message);
            }
            const deletedDrop = [];
            const deletedHandoff = [];
            for (const [sku, row] of existing ? existingMap : []) {
                if (row.state === 'deleted_in_store') continue;
                if (row.shopifyProductId && !existing.has(row.shopifyProductId)) {
                    if (ownershipBySku.get(sku) === 'create_then_handoff') deletedHandoff.push(sku);
                    else deletedDrop.push(sku);
                }
            }
            // What the merchant deleted must be recorded before anything is sent, so an error here
            // ends the run: going on would lose the deletion and create the listing again.
            if (deletedDrop.length) {
                await productMap.deleteBySkus(connection._id, deletedDrop);
                for (const sku of deletedDrop) existingMap.delete(sku);
                console.log(`[shopify] pre-flight dropped ${deletedDrop.length} mapping(s) for deleted products (${connection.shopDomain})`);
            }
            if (deletedHandoff.length) {
                await productMap.markDeletedInStore(connection._id, deletedHandoff);
                // Keep the rows in the in-memory map but flip their state so the push/match
                // phases skip them (they stay "mapped" → never re-created this run).
                for (const sku of deletedHandoff) existingMap.get(sku).state = 'deleted_in_store';
                console.log(`[shopify] ${deletedHandoff.length} handoff product(s) removed in store — kept as warnings, not recreated (${connection.shopDomain})`);
            }
        }

        // Every ACTIVE location in the store, read once per run. Synced items are activated at all
        // of them so any location can fulfil them (stock still only lands at the scope's own
        // location). Non-fatal: if the lookup fails the spread is skipped for this run.
        // Third-party fulfilment locations (3PL / Shopify Fulfillment Network) are excluded: their
        // inventory is owned by that service and an app can't activate items there.
        let allLocationIds = [];
        let locationCount = 0; // TOTAL, including the ones we skip — sizes the levels lookup
        try {
            const locations = await listLocations(connection.shopDomain, token);
            locationCount = locations.length;
            allLocationIds = locations
                .filter((l) => l.active && !l.fulfillmentServiceId)
                .map((l) => l.id)
                .filter(Boolean);
        } catch (err) {
            console.error('[shopify] location list failed:', err.message);
        }

        // Run each scope target at its own location AND its own push config, accumulating into the
        // shared run state. Each source gets an "effective connection" — the real connection with
        // its config swapped for the scope's effective config and the scope's location — so every
        // downstream push helper (which reads `connection.config.*`) works unchanged.
        for (const t of targets) {
            if (!t.items.length) continue;
            // `scopeId` names the source on every product it creates (`portal-source:<id>`).
            const scopeConn = { ...connection, config: resolveScopeConfig(connection, t), shopifyLocationId: t.locationId, scopeId: t.id || null };
            // Per-source AI-categorization for tags: override the export config's aiExportId when
            // the scope sets one. An own-source scope has no export config at all, so it gets a
            // synthetic one carrying just the filter — `resolveTagsArray` then merges the feed's
            // ingest-time tags with the AI categories (the only other reader, `option1Name`,
            // correctly falls back to the connection-level variant option name).
            const tagExportConfig = t.aiExportId
                ? { ...(t.exportConfig || {}), filters: { ...(t.exportConfig?.filters || {}), aiExportId: t.aiExportId } }
                : t.exportConfig;
            await runScopeTarget({
                connection: scopeConn, token, job,
                scopedProducts: t.scopedProducts, items: t.items, locationId: t.locationId, exportConfig: tagExportConfig,
                existingMap, counts, errors, unmatched, staleSkus, allLocationIds, locationCount,
                unfinished: unfinished.filter((u) => u.scopeId === scopeConn.scopeId)
            });
        }

        // Drop any stale mappings discovered this run; they re-match on the next sync.
        if (staleSkus.size) await productMap.deleteBySkus(connection._id, [...staleSkus]);

        counts.unmatched = unmatched.length;
        await finish(counts.failed || counts.unmatched ? 'partial' : 'done', counts.failed ? 'failed' : 'done');
    } catch (err) {
        console.error(`[shopify] sync run ${job._id} failed:`, err.code || '', err.message);
        await finish('failed', 'failed', err.message);
    }
}

/**
 * Public entry point for a manual / triggered stock sync. Validates the connection is
 * active, opens a run, and kicks off {@link executeRun} **in the background** (serialized
 * per shop). Returns the run document so the API can respond 202 with an id to poll.
 *
 * Rejects fast (typed errors) when the connection isn't syncable or a run is already in
 * flight for the shop, so a double-click can't launch two overlapping runs.
 *
 * @param {string} connectionId
 * @param {{ trigger?: string }} [opts]
 * @returns {Promise<Object>} the started job
 */
async function startStockSync(connectionId, { trigger = 'manual', scopeIds = null } = {}) {
    const connection = await connectionService.getConnectionWithToken(connectionId);
    if (!connection) {
        throw Object.assign(new Error('Connection not found'), { code: 'NOT_FOUND' });
    }
    if (connection.status !== 'active' || !connection.accessTokenEnc) {
        throw Object.assign(new Error('Connection is not active'), { code: 'NOT_ACTIVE' });
    }
    if (queue.isBusy(connection.shopDomain)) {
        throw Object.assign(new Error('A sync is already running for this store'), { code: 'SYNC_BUSY' });
    }

    // Resolve a valid (refreshed) token BEFORE opening a run, so a connection needing
    // re-auth fails fast with a clear 401 instead of a background "failed" run.
    const token = await getValidAccessToken(connection._id);

    // Clean up any zombie 'running' rows from a prior crash before opening a fresh run.
    await syncJobs.failStaleRuns(connection._id);
    const job = await syncJobs.startRun(connection._id, connection.shopDomain, { type: 'inventory', trigger, scopeIds });

    // Fire-and-forget under the per-shop lock; the controller already has the job id.
    queue.runExclusive(connection.shopDomain, () => executeRun(connection, job, token)).catch((err) => {
        console.error(`[shopify] unexpected sync error for ${connection.shopDomain}:`, err.message);
    });

    return job;
}

/**
 * Fans a sync out across every sync-ready connection — the automatic triggers (design §8.1):
 * the PNV-end delta push and the n8n nightly reconcile both call this. Each connection's run
 * is kicked off in the background (serialized per shop), so this returns quickly after setup.
 * Connections that aren't ready / are busy / need re-auth are skipped, never throwing.
 *
 * @param {{ trigger?: string }} [opts]
 * @returns {Promise<Array<{ shop: string, jobId?: string, skipped?: string }>>}
 */
async function syncAllConnections({ trigger = 'reconcile' } = {}) {
    const connections = await connectionService.listActiveSyncable();
    const results = [];
    for (const conn of connections) {
        try {
            const job = await startStockSync(conn._id, { trigger });
            results.push({ shop: conn.shopDomain, jobId: job._id.toString() });
        } catch (err) {
            // SYNC_BUSY / REAUTH_REQUIRED / NO_EXPORT_CONFIG etc. — skip this store, keep going.
            results.push({ shop: conn.shopDomain, skipped: err.code || err.message });
        }
    }
    return results;
}

/**
 * Fans the Shopify push out across every connection whose scope is a given Own Source feed —
 * called by the importer after a feed re-imports so its change propagates to consuming stores.
 * Each run is started in the background (serialized per shop); never throws.
 * @param {string} feedId
 * @param {{ trigger?: string }} [opts]
 */
async function syncConnectionsForFeed(feedId, { trigger = 'feed' } = {}) {
    const connections = await connectionService.listConnectionsForFeed(feedId);
    const results = [];
    for (const conn of connections) {
        try {
            const job = await startStockSync(conn._id, { trigger });
            results.push({ shop: conn.shopDomain, jobId: job._id.toString() });
        } catch (err) {
            results.push({ shop: conn.shopDomain, skipped: err.code || err.message });
        }
    }
    return results;
}

module.exports = {
    startStockSync,
    applyTitlePrefix,
    syncAllConnections,
    syncConnectionsForFeed,
    // exported for tests / future triggers (PNV delta, n8n reconcile)
    executeRun,
    getScopeList,
    resolveScopeConfig,
    buildScope,
    buildExternalScope,
    resolvePriceOpts,
    resolvePushPrice,
    resolvePushCompareAt,
    resolveCreatePrices,
    pushNewProducts,
    pushPortalAuthoritative,
    pushImages,
    resolveOptionValues,
    planOptionValueRepair,
    toFetchableUrl
};
