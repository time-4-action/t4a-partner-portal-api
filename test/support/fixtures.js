/**
 * Seed data for the behaviour tests. Deliberately awkward: missing vs null fields, ties and mixed
 * case in names, numbers where strings are usual, duplicate codes, NaN prices, legacy shapes.
 * Dates are fixed and outside the "now" window of normalise.js.
 */
const { encryptToken, hashClaimToken } = require('../../src/services/shopify/crypto.service');
const { createHash } = require('node:crypto');

const oid = (n) => n.toString(16).padStart(24, '6a0000000000000000000000'.slice(0, 24));
const d = (s) => new Date(s);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

const ALICE = { sub: 'auth0|alice', email: 'alice@example.com' };
const BOB = { sub: 'auth0|bob', email: 'bob@example.com' };
const SHOP_A = 'alice-one.myshopify.com';
const SHOP_B = 'alice-two.myshopify.com';
const SHOP_C = 'bob-store.myshopify.com';

const ID = {
    setA: oid(1), setB: oid(2), setOff: oid(3),
    cfgShopify: oid(16), cfgSimple: oid(17), cfgInventory: oid(18), cfgLegacy: oid(19), cfgInactive: oid(20), cfgBob: oid(21), cfgAll: oid(22), cfgFiltered: oid(23),
    connA: oid(32), connB: oid(33), connC: oid(34), connPending: oid(35), connGone: oid(36), connCustom: oid(37),
    catWind: oid(48), catFoil: oid(49), catLower: oid(50), catOther: oid(51), catNoLabel: oid(52), catB: oid(53)
};
const product = (n) => oid(256 + n);
const external = (n) => oid(512 + n);

const rrp = (y, price, vat = 22) => ({ name: `RRP ${y}`, valid_from: d(`${y}-01-01T00:00:00.000Z`), price, vat });
const future = (price) => ({ name: 'RRP 2040', valid_from: d('2040-01-01T00:00:00.000Z'), price, vat: 0 });

const variant = (code, extra = {}) => ({
    code, ean_code: `38${code.length}${code}`, token: code.toLowerCase(), product_name: `Variant ${code}`, size: '', stock_amount: 1,
    images: [], published: true, archived: false, cart: true, new: false, recomended: false, pricelist: [rrp(2025, 100)], ...extra
});

const products = [
    { _id: product(1), code: 'QT', ean_code: '', product_name: 'Patrik QT-Wave', token: 'patrik-qt-wave', short_description: 'Short <b>&amp;</b> sweet', detailed_description: '<p>Line 1\r\nLine 2, "quoted"; ]]&gt; ž</p>',
        categories: ['Windsurf', 'Boards'], images: ['https://cdn.example.test/qt 1.jpg', 'https://cdn.example.test/qt-2.jpg'], additional_content: ['<table><tr><td>1</td></tr></table>'],
        published: true, archived: false, cart: false, mission: false, new: true, recomended: false, size: '', stock_amount: 0, pricelist: [],
        child_products: [
            variant('QT-71', { size: '71', stock_amount: 3, images: ['https://cdn.example.test/v71.jpg'], pricelist: [rrp(2025, 1999.9), rrp(2026, 2099.5), future(2222)] }),
            variant('QT-77', { size: '77', stock_amount: 0, pricelist: [rrp(2026, 2199), rrp(2025, 2050)] }),
            variant('QT-82', { published: false, stock_amount: 9 }),
            variant('QT-85', { size: '', product_name: 'Patrik QT-Wave 85 l', stock_amount: 2.5, pricelist: [rrp(2025, 0.1 + 0.2, 9.5)] })
        ],
        ai_categories: [{ exportId: ID.setA, categoryId: ID.catWind, categoryName: 'Windsurf / Boards' }], active: true, createdAt: d('2025-01-02T03:04:05.678Z'), updatedAt: d('2025-06-01T00:00:00.000Z') },
    // `active` missing: part of `{active: {$ne: false}}`, not of `{active: true}`.
    { _id: product(2), code: 'NOACT', product_name: 'No active flag', token: 'noact', published: true, stock_amount: 4, child_products: [], pricelist: [rrp(2025, 10)], categories: ['Accessories'], images: [] },
    { _id: product(3), code: 'NULLACT', product_name: 'Null active flag', token: 'nullact', published: true, active: null, stock_amount: 5, child_products: [], pricelist: null, categories: null, images: null },
    { _id: product(4), code: 'OFF', product_name: 'Switched off', token: 'off', published: true, active: false, stock_amount: 7, child_products: [], pricelist: [rrp(2025, 11)] },
    { _id: product(5), code: 'UNPUB', ean_code: '3830000000055', product_name: 'Unannounced board', token: 'unpub', published: false, active: true, stock_amount: 7, child_products: [variant('UNPUB-1')], pricelist: [] },
    // Ties and case in the sort key.
    { _id: product(6), code: 'QT-B', product_name: 'Patrik QT-Wave', token: 'patrik-qt-wave-b', published: true, active: true, stock_amount: 1, child_products: [], pricelist: [rrp(2025, 50), rrp(2026, 60)], categories: ['Windsurf'], images: ['https://cdn.example.test/b.jpg'] },
    { _id: product(7), code: 'LOWER', product_name: 'aeron foil', token: 'aeron-foil', published: true, active: true, stock_amount: 1, child_products: [], pricelist: [{ name: 'RRP 2025', price: 5 }], categories: [], images: [], recomended: true },
    { _id: product(8), code: 'NONAME', token: 'noname', published: true, active: true, stock_amount: 1, child_products: [], pricelist: [], ean_code: null },
    { _id: product(9), code: 'NULLNAME', product_name: null, token: null, published: true, active: true, stock_amount: null, child_products: null, pricelist: [rrp(2025, 1)] },
    { _id: product(10), code: 'COLN', product_name: 'Čoln ČRN Ärmel', token: 'coln', published: true, active: true, stock_amount: 2, ean_code: '383-ČŠ', child_products: [variant('coln-š', { product_name: 'čoln Črn XL' })], pricelist: [], categories: ['Čolni / Črni', 'Boats'], images: [] },
    // The same digits as a number and as text are two different products.
    { _id: product(11), code: 12345, product_name: 'Numeric code', token: 'numeric', published: true, active: true, stock_amount: 1, child_products: [], pricelist: [rrp(2025, 3)] },
    { _id: product(12), code: '12345', product_name: 'Text code', token: 'text', published: true, active: true, stock_amount: '6', child_products: [], pricelist: [rrp(2025, 4)] },
    // NaN is what `parseFloat('on request')` stores.
    { _id: product(13), code: 'NAN', product_name: 'NaN price', token: 'nan', published: true, active: true, stock_amount: 1, child_products: [variant('NAN-1', { pricelist: [{ name: 'RRP 2025', valid_from: d('2025-01-01T00:00:00.000Z'), price: NaN, vat: NaN }] })], pricelist: [] },
    // Two documents with one code: reads see both, an upsert touches the first.
    { _id: product(14), code: 'DUP', product_name: 'Duplicate one', token: 'dup', published: true, active: true, stock_amount: 1, child_products: [], pricelist: [rrp(2025, 7)] },
    { _id: product(15), code: 'DUP', product_name: 'Duplicate two', token: 'dup', published: true, active: true, stock_amount: 2, child_products: [], pricelist: [rrp(2025, 8)] },
    { _id: product(16), code: 'RX', product_name: 'T-Wave (85) [V2] + 100%_x', token: 'rx', published: true, active: true, stock_amount: 1, child_products: [variant('RX.1', { product_name: 'T-Wave (85) a' }), variant('RX.2', { product_name: 'Other b' })], pricelist: [], images: ['https://cdn.example.test/close-out/x.jpg'] },
    { _id: product(17), code: 'ARCH', product_name: 'CLOSE OUT archived', token: 'arch', published: true, active: true, archived: true, stock_amount: 1, child_products: [variant('ARCH-1', { archived: true })], pricelist: [], detailed_description: '', short_description: null,
        ai_categories: [{ exportId: ID.setA, categoryId: ID.catFoil, categoryName: 'Katalog / Foils', manual: true, at: d('2025-05-05T05:05:05.005Z') }, { exportId: ID.setB, categoryId: ID.catB, categoryName: 'Set B' }] },
    { _id: product(18), code: 'STRDATE', product_name: 'String valid_from', token: 'strdate', published: true, active: true, stock_amount: 1, child_products: [variant('STRDATE-1', { pricelist: [{ name: 'VPC', valid_from: '2025-03-01', price: 42, vat: 22 }, { name: 'NODATE', price: 1 }, { name: null, price: 2 }, { price: 3 }] })], pricelist: [], legacy: { a: null, 'b c': [1, null, { z: undefined }] } },
    { _id: product(19), code: 'HIDDENKID', product_name: 'Parent of hidden', token: 'hk', published: true, active: true, stock_amount: 1, child_products: [variant('SECRET-1', { published: false, product_name: 'Secret kid' })], pricelist: [rrp(2025, 9)] },
    { _id: product(20), code: 'BIG', product_name: 'Big numbers 🏄', token: 'big', published: true, active: true, stock_amount: 2147483648, child_products: [], pricelist: [rrp(2025, 123456789.123)], images: ['https://cdn.example.test/ž č.jpg'] }
];

const extVariant = (code, extra = {}) => ({ code, ean_code: null, token: code.toLowerCase(), product_name: code, size: '', stock_amount: 5, published: true, images: [], pricelist: [{ name: 'Point-7 Feed', valid_from: '2025-11-01T10:00:00.000Z', price: 100, vat: 22 }], ...extra });
const ext = (n, feedId, externalId, extra = {}) => ({
    _id: external(n), externalId, source: `own:${feedId}`, code: externalId, token: externalId.toLowerCase(), product_name: `Ext ${externalId}`, detailed_description: '<p>Sail &amp; mast</p>', short_description: '',
    vendor: 'Point-7', categories: ['Sails'], images: [], published: true, active: true, stock_amount: 0, ean_code: null, child_products: [extVariant(`${externalId}-1`)], pricelist: [], tags: ['wave'],
    contentHash: `h${n}`, imageHash: 'i', feedId, ownerSub: ALICE.sub, importRunId: 'imp_old', importedAt: d('2025-11-02T00:00:00.000Z'), createdAt: d('2025-10-01T00:00:00.000Z'), ...extra
});
const external_products = [
    ext(1, 'feed_p7', 'P7-Z', { product_name: 'zeta', ai_categories: [{ exportId: ID.setA, categoryId: ID.catWind, categoryName: 'Windsurf / Boards', contentHash: 'h1', at: d('2025-11-02T00:00:00.000Z') }] }),
    ext(2, 'feed_p7', 'P7-A', { product_name: 'Alpha', ai_categories: [{ exportId: ID.setA, categoryId: ID.catWind, categoryName: 'Windsurf / Boards', contentHash: 'stale' }] }),
    ext(3, 'feed_p7', 'P7-M', { product_name: 'Alpha', ai_categories: [{ exportId: ID.setA, categoryId: ID.catFoil, categoryName: 'Foils', manual: true, at: d('2025-11-02T00:00:00.000Z') }] }),
    ext(4, 'feed_p7', 'P7-N', { product_name: 'beta', contentHash: undefined, ai_categories: [{ exportId: ID.setA, categoryId: ID.catFoil, categoryName: 'Foils' }] }),
    ext(5, 'feed_p7', 'P7-OFF', { product_name: 'Delisted', active: false, published: false }),
    ext(6, 'feed_p7', 'p7-lower', { child_products: [extVariant('p7-lower-1', { stock_amount: 0 }), extVariant('p7-lower-2', { published: false })] }),
    ext(7, 'feed_other', 'P7-Z', { vendor: null, ownerSub: BOB.sub, ai_categories: [{ exportId: ID.setB, categoryId: ID.catB, categoryName: 'Set B' }] })
];

const exports_ = [
    { _id: ID.setA, name: 'Set A', description: 'first', aiCategorizationEnabled: true, roles: [], users: [] },
    { _id: ID.setB, name: 'Set B', aiCategorizationEnabled: true },
    { _id: ID.setOff, name: 'Off', description: '', aiCategorizationEnabled: false, roles: ['x'], users: ['y'] },
    { _id: oid(4), name: 'Text true', aiCategorizationEnabled: 'true' }
];
const categories = [
    { _id: ID.catWind, exportId: ID.setA, label: 'Windsurf / Boards' }, { _id: ID.catLower, exportId: ID.setA, label: 'accessories' },
    { _id: ID.catFoil, exportId: ID.setA, label: 'Foils' }, { _id: ID.catOther, exportId: ID.setA, label: 'Čolni' }, { _id: ID.catNoLabel, exportId: ID.setA },
    { _id: oid(54), exportId: ID.setA, label: 'Foils' }, { _id: ID.catB, exportId: ID.setB, label: 'Set B' }
];

const filters = (extra = {}) => ({ search: '', stockStatus: 'all', minPrice: '', maxPrice: '', category: [], aiExportId: 'all', aiCategory: [], imageFilter: 'all', showNew: false, showRecommended: false, excludeCloseOut: false, ...extra });
const PRIORITY = [{ name: 'RRP 2026', enabled: true, priority: 0 }, { name: 'RRP 2025', enabled: true, priority: 1 }];
const apiKey = (raw, extra = {}) => ({ keyId: `key-${raw}`, name: raw, keyHash: sha256(raw), keyPrefix: raw.slice(0, 16), createdAt: d('2025-02-02T00:00:00.000Z'), createdBy: ALICE.sub, lastUsedAt: null, isActive: true, ...extra });
const cfg = (_id, name, extra = {}) => ({
    _id, name, description: null, preset: 'simple', selectedFields: ['product_name', 'variant_name', 'sku', 'ean', 'price', 'vat', 'stock', 'categories'], filters: filters(), pricelistPriority: PRIORITY,
    aiLeafMode: { ai_tags: false, ai_category_names: false }, inventoryLocationName: null, option1Name: null, owner: ALICE, accessList: [], apiKeys: [], isActive: true, createdBy: null,
    createdAt: d('2025-03-01T00:00:00.000Z'), updatedAt: d('2025-03-01T00:00:00.000Z'), ...extra
});
/* Every column the CSV builder knows, so an export shows any field that changed. */
const ALL_FIELDS = Object.keys(require('../../src/services/customExport.service').COLUMN_HEADERS);
const export_configs = [
    cfg(ID.cfgShopify, 'Alice Shopify', { preset: 'shopify', selectedFields: ['handle', 'title', 'body_html', 'vendor', 'type', 'tags', 'published', 'option1_name', 'option1_value', 'variant_sku', 'variant_price', 'variant_compare_at_price', 'variant_inventory_qty', 'variant_barcode', 'image_src', 'variant_image'],
        filters: filters({ aiExportId: 'all' }), option1Name: 'Volume', apiKeys: [apiKey('pk_live_key'), apiKey('pk_revoked', { isActive: false })], accessList: [{ email: BOB.email, sub: null, grantedAt: d('2025-04-01T00:00:00.000Z'), grantedBy: ALICE.sub }, { email: 'carol@example.com', sub: 'auth0|carol', grantedAt: d('2025-04-02T00:00:00.000Z'), grantedBy: ALICE.sub }], createdAt: d('2025-03-05T00:00:00.000Z') }),
    cfg(ID.cfgSimple, 'alice simple'),
    cfg(ID.cfgInventory, 'Alice stock', { preset: 'inventory', selectedFields: ['sku'], inventoryLocationName: 'Main', createdAt: d('2025-03-04T00:00:00.000Z') }),
    { _id: ID.cfgLegacy, name: 'Legacy ownerless', preset: 'detailed', selectedFields: ['variant_title', 'sku'], filters: { ...filters(), category: 'all', aiCategory: 'all' }, pricelistPriority: [], isActive: true },
    cfg(ID.cfgInactive, 'Alice deleted', { isActive: false }),
    cfg(ID.cfgBob, 'Bob only', { owner: BOB, createdAt: d('2025-03-01T00:00:00.000Z') }),
    cfg(ID.cfgAll, 'Every field', { preset: 'detailed', selectedFields: ALL_FIELDS, owner: { sub: null, email: null }, createdAt: null }),
    cfg(ID.cfgFiltered, 'Filtered', { filters: filters({ stockStatus: 'in_stock', aiExportId: ID.setA, minPrice: '100', excludeCloseOut: true }), selectedFields: ['sku', 'price', 'ai_tags', 'ai_category_full'], createdAt: d('2025-03-09T00:00:00.000Z') })
];

const baseConfig = {
    exportConfigId: null, pricelistPriority: [], priceVatMode: 'inclusive', priceFactor: 1, priceRounding: { enabled: false, mode: 'up', step: 1, offset: 0, alwaysAdvance: false }, futureDatedGuard: true,
    compareAtPricelist: null, priceFields: 'price_and_compare_at', existingSalePolicy: 'overwrite', syncStock: true, syncNewProducts: false, syncPrices: false, syncDescriptions: false, syncTags: true, syncImages: false,
    ownership: 'stock_only', publicationIds: [], titlePrefix: '', reviewNewProducts: false
};
const conn = (_id, owner, shopDomain, extra = {}) => ({
    _id, ownerSub: owner.sub, ownerEmail: owner.email, shopDomain, accessTokenEnc: encryptToken(`token-${shopDomain}`), refreshTokenEnc: encryptToken(`refresh-${shopDomain}`), tokenExpiresAt: d('2040-01-01T00:00:00.000Z'), refreshTokenExpiresAt: d('2040-01-01T00:00:00.000Z'),
    authMethod: 'oauth', scopes: ['read_products', 'write_products', 'read_publications', 'write_publications'], shopName: `Shop ${shopDomain}`, shopCurrency: 'EUR', status: 'active', updatedAt: d('2025-05-01T00:00:00.000Z'),
    shopifyLocationId: 'gid://shopify/Location/1', config: baseConfig, installedAt: d('2025-01-01T00:00:00.000Z'), lastSyncAt: null, lastSyncStatus: null, ...extra
});
const shopify_connections = [
    conn(ID.connA, ALICE, SHOP_A, {
        config: { ...baseConfig, scopes: [
            // The first scope pre-dates scope ids: reading it over the Sources API must stamp one.
            { type: 'export_config', exportConfigId: ID.cfgShopify, locationId: 'gid://shopify/Location/1', ownership: 'portal_authoritative', syncStock: true, syncNewProducts: true, syncPrices: true, syncDescriptions: true, syncTags: true, syncImages: true, pricelistPriority: PRIORITY, compareAtPricelist: 'RRP 2025', priceFactor: 1.1, priceRounding: { enabled: true, mode: 'up', step: 1, offset: 0.99, alwaysAdvance: false }, publicationIds: ['gid://shopify/Publication/10'], aiExportId: ID.setA, titlePrefix: '{vendor} -' },
            { id: 'sc_feed', name: 'Point-7', enabled: true, type: 'own_source', feedId: 'feed_p7', locationId: 'gid://shopify/Location/2', ownership: 'create_then_handoff', syncPrices: true, pricelistPriority: [], reviewNewProducts: true }
        ] },
        apiKeys: [{ ...apiKey('sk_t4a_live'), last4: 'live', revokedAt: null }, { ...apiKey('sk_t4a_revoked', { isActive: false }), last4: 'oked', revokedAt: d('2025-06-01T00:00:00.000Z') }], lastSyncAt: d('2025-07-01T00:00:00.000Z'), lastSyncStatus: 'done'
    }),
    conn(ID.connB, ALICE, SHOP_B, { config: { ...baseConfig, exportConfigId: ID.cfgSimple }, authMethod: 'custom_app', refreshTokenEnc: null, tokenExpiresAt: null, refreshTokenExpiresAt: null, displayName: 'Second', installedAt: d('2024-12-01T00:00:00.000Z'), updatedAt: d('2025-06-01T00:00:00.000Z'), lastSyncAt: d('2025-06-30T00:00:00.000Z'), lastSyncStatus: 'failed' }),
    conn(ID.connC, BOB, SHOP_C, { config: { ...baseConfig, scope: { type: 'own_source', feedId: 'feed_p7' } }, tokenExpiresAt: d('2025-01-01T00:00:00.000Z'), appClientId: 'bob-app', appClientSecretEnc: encryptToken('bob-secret'), authMethod: 'custom_oauth' }),
    { ...conn(ID.connPending, { sub: null, email: null }, 'pending.myshopify.com', { status: 'pending', claimTokenHash: hashClaimToken('claim-1'), createdAt: d('2025-01-01T00:00:00.000Z') }) },
    conn(ID.connGone, ALICE, 'gone.myshopify.com', { status: 'uninstalled', accessTokenEnc: null, refreshTokenEnc: null }),
    conn(ID.connCustom, BOB, 'empty.myshopify.com', { config: { ...baseConfig, scopes: [] }, status: 'error' })
];

const mapRow = (n, connectionId, shopDomain, parentCode, sku, extra = {}) => ({
    _id: oid(768 + n), connectionId, shopDomain, parentCode, variantCode: sku === parentCode ? null : sku, sku, barcode: null, shopifyProductId: `gid://shopify/Product/${parentCode}`, shopifyVariantId: `gid://shopify/ProductVariant/${sku}`,
    shopifyInventoryItemId: `gid://shopify/InventoryItem/${sku}`, matchedAt: d('2025-07-01T00:00:00.000Z'), updatedAt: d('2025-07-01T00:00:00.000Z'), createdAt: d('2025-07-01T00:00:00.000Z'), ...extra
});
const shopify_product_map = [
    mapRow(1, ID.connA, SHOP_A, 'QT', 'QT-71', { state: 'synced', error: null, lastHash: 'x', lastPushedAt: d('2025-07-01T00:00:00.000Z'), stockLocationId: 'gid://shopify/Location/1', lastCompareAt: null }),
    // No `lastCompareAt` at all: the sale policy reads that differently from null.
    mapRow(2, ID.connA, SHOP_A, 'QT', 'QT-77', { state: 'synced', error: null }),
    mapRow(3, ID.connA, SHOP_A, 'P7-Z', 'P7-Z-1', { state: 'synced', error: null }),
    mapRow(4, ID.connA, SHOP_A, 'P7-A', 'P7-A-1', { state: 'deleted_in_store', deletedInStoreAt: d('2025-08-01T00:00:00.000Z'), recreateRequested: false }),
    mapRow(5, ID.connA, SHOP_A, 'P7-A', 'P7-A-2', { state: 'deleted_in_store', deletedInStoreAt: d('2025-08-01T00:00:00.000Z'), recreateRequested: false }),
    mapRow(6, ID.connA, SHOP_A, 'P7-M', 'P7-M-1', { state: 'error', error: 'boom' }),
    mapRow(7, ID.connA, SHOP_A, 'NEVER', 'NEVER-1'),
    mapRow(8, ID.connB, SHOP_B, 'QT', 'QT-71', { state: 'synced' })
];

const job = (n, connectionId, startedAt, extra = {}) => ({
    _id: oid(1024 + n), connectionId, shopDomain: SHOP_A, type: 'inventory', trigger: 'manual', scopeIds: null, status: 'done', attempts: 1, counts: { inScope: 3, matched: 3, pushed: 3, unmatched: 0, failed: 0 }, unmatched: [], errors: [], error: null,
    startedAt: d(startedAt), finishedAt: d(startedAt), createdAt: d(startedAt), updatedAt: d(startedAt), scopes: [], ...extra
});
const shopify_sync_jobs = [
    job(1, ID.connA, '2025-07-01T00:00:00.000Z'),
    job(2, ID.connA, '2025-07-03T00:00:00.000Z', { scopeIds: ['sc_feed'], status: 'partial', scopes: [{ id: 'sc_feed', type: 'own_source', source: 'Point-7', products: 2 }], unmatched: [{ sku: 'X', parentCode: 'Y', reason: 'No SKU / barcode match in store', tone: 'red' }], counts: { inScope: 2, unmatched: 1 } }),
    job(3, ID.connA, '2025-07-02T00:00:00.000Z', { scopes: [{ id: 'sc_other', type: 'export_config', products: 1 }] }),
    // Same start time twice: the order must be the insertion order.
    job(4, ID.connA, '2025-07-02T00:00:00.000Z', { scopeIds: undefined, scopes: [{ type: 'export_config', products: 9 }], errors: ['plain text', { error: 'obj' }], status: 'failed', error: 'x' }),
    job(5, ID.connB, '2025-07-04T00:00:00.000Z', { status: 'running', finishedAt: null }),
    job(6, ID.connB, '2025-07-01T00:00:00.000Z', { status: 'running', finishedAt: null })
];

const own_sources = [
    { _id: oid(1280), ownerSub: ALICE.sub, ownerEmail: ALICE.email, feedId: 'feed_p7', brand: 'Point-7', status: 'active', feed: { url: 'https://feeds.example.test/p7.json', authHeaderName: 'X-Token', authTokenEnc: encryptToken('feed-secret') },
        schedule: { enabled: true, frequency: 'daily', everyHours: 6, timeOfDay: '03:00', weekday: 1, timezone: 'Europe/Ljubljana' }, nextRunAt: d('2040-06-01T01:00:00.000Z'), lockedUntil: null, runningBy: null,
        options: { defaultStatus: 'active', removalPolicy: 'delist', maxStalenessHours: 48, allowEmptyFeed: false }, aiCategorization: { enabled: false, exportIds: [ID.setA] },
        health: { lastFetchAt: null, lastValidatedAt: null, lastImportAt: d('2025-07-01T00:00:00.000Z'), lastResult: 'ok', lastError: null, counts: { products: 6, variants: 7, created: 0, updated: 6, removed: 0 } }, createdAt: d('2025-02-01T00:00:00.000Z'), updatedAt: d('2025-02-01T00:00:00.000Z') },
    // Registered before per-feed categorization; later in the list by creation, no import yet.
    { _id: oid(1281), ownerSub: ALICE.sub, ownerEmail: ALICE.email, feedId: 'feed_old', brand: 'Old', status: 'paused', feed: { url: 'https://feeds.example.test/old.json' }, schedule: { enabled: false }, aiCategorization: { enabled: true, exportId: ID.setB }, health: { lastResult: null }, createdAt: d('2025-01-01T00:00:00.000Z') },
    { _id: oid(1282), ownerSub: BOB.sub, feedId: 'feed_other', brand: 'Other', status: 'error', feed: { url: 'https://feeds.example.test/other.json', authTokenEnc: null }, schedule: { enabled: true, frequency: 'every_hours', everyHours: 6 }, nextRunAt: d('2039-06-01T01:00:00.000Z'), aiCategorization: { enabled: true, exportIds: [ID.setA, ID.setB] }, health: { lastImportAt: d('2025-06-01T00:00:00.000Z'), lastResult: 'invalid', lastError: { code: 'INVALID' } }, createdAt: d('2025-03-01T00:00:00.000Z') }
];

const event = (n, who, eventType, timestamp, extra = {}) => ({ _id: oid(1536 + n), ownerSub: who.sub, email: who.email, eventType, resourceType: null, resourceId: null, metadata: {}, timestamp: d(timestamp), ...extra });
const recent = new Date(Date.now() - 86_400_000 * 2);
const activity_log = [
    event(1, ALICE, 'login', '2025-07-01T00:00:00.000Z'), event(2, ALICE, 'login', '2025-07-02T00:00:00.000Z'), event(3, ALICE, 'login', '2025-07-02T00:00:00.000Z'),
    event(4, ALICE, 'export_download', '2025-07-05T00:00:00.000Z', { resourceType: 'export_config', resourceId: ID.cfgSimple, metadata: { format: 'csv' } }),
    { ...event(5, ALICE, 'export_download', recent, { resourceId: ID.cfgShopify }) }, { ...event(6, ALICE, 'export_download', recent, { resourceId: ID.cfgShopify }) }, { ...event(7, ALICE, 'export_download', recent, { resourceId: 'gone' }) },
    { ...event(8, ALICE, 'export_download', recent, { resourceId: ID.cfgShopify }) },
    event(9, BOB, 'feed_add', '2025-07-01T00:00:00.000Z')
];
const partner_activity = [
    { _id: oid(1792), ownerSub: ALICE.sub, email: ALICE.email, lastActiveAt: d('2025-07-05T00:00:00.000Z'), loginCount: 3 },
    { _id: oid(1793), ownerSub: 'auth0|only-login', email: null, lastActiveAt: d('2025-07-06T00:00:00.000Z') }
];
const partner_notes = [
    { _id: oid(1808), ownerSub: ALICE.sub, text: 'old', authorName: 'Admin', authorEmail: null, createdAt: d('2025-01-01T00:00:00.000Z') },
    { _id: oid(1809), ownerSub: ALICE.sub, text: 'new', authorName: 'Admin', authorEmail: 'admin@example.com', createdAt: d('2025-02-01T00:00:00.000Z') }
];
const pnv_sync_runs = [
    { _id: oid(1824), trigger: 'schedule', result: 'ok', error: null, stats: { created: 1 }, startedAt: d('2025-07-01T00:00:00.000Z'), finishedAt: d('2025-07-01T00:01:00.000Z'), durationMs: 60000, createdAt: d('2025-07-01T00:01:00.000Z') },
    { _id: oid(1825), trigger: 'manual', result: 'error', error: 'x', stats: null, startedAt: d('2025-07-02T00:00:00.000Z'), finishedAt: d('2025-07-02T00:01:00.000Z'), durationMs: 60000, createdAt: d('2025-07-02T00:01:00.000Z') },
    { _id: oid(1826), trigger: 'manual', result: 'ok', startedAt: null, createdAt: d('2025-07-03T00:01:00.000Z') }
];
const external_import_runs = [
    { _id: oid(1840), feedId: 'feed_p7', ownerSub: ALICE.sub, trigger: 'manual', result: 'ok', counts: { products: 1 }, error: null, startedAt: d('2025-07-01T00:00:00.000Z'), finishedAt: d('2025-07-01T00:00:01.000Z') },
    { _id: oid(1841), feedId: 'feed_p7', ownerSub: ALICE.sub, trigger: 'schedule', result: 'invalid', counts: null, error: { code: 'INVALID' }, startedAt: d('2025-07-02T00:00:00.000Z'), finishedAt: d('2025-07-02T00:00:01.000Z') }
];
const scheduler_state = [
    { _id: 'shopify-pending-cleanup', lastSweepAt: d('2025-07-01T00:00:00.000Z'), lastRemoved: 0, intervalMs: 600000, pendingTtlMs: 3600000 },
    { _id: 'pnv-products-sync', schedule: '0 * * * *', nextRunAt: d('2040-07-01T00:00:00.000Z'), updatedAt: d('2025-07-01T00:00:00.000Z'), lockedUntil: null, runningBy: null, lastResult: 'ok', lastStats: { created: 1, aiRuns: [] } }
];
const ai_categorization_runs = [
    { _id: oid(1856), exportId: ID.setA, status: 'done', error: null, total: 3, processed: 3, categorized: 3, batch: 1, totalBatches: 1, startedAt: d('2025-07-01T00:00:00.000Z'), finishedAt: d('2025-07-01T00:00:01.000Z'), updatedAt: d('2025-07-01T00:00:01.000Z') },
    { _id: oid(1857), exportId: `${ID.setA}:feed_other`, feedId: 'feed_other', setId: ID.setA, status: 'running', updatedAt: d('2025-07-01T00:00:01.000Z') }
];
const shopify_app_registrations = [];
const aiAnalytics = [{ _id: oid(1872), exportId: ID.setA, model: 'm', input_tokens: 1, output_tokens: 2, total_tokens: 3, ts: d('2025-07-01T00:00:00.000Z') }];

const seeds = { products, external_products, own_sources, external_import_runs, export_configs, exports: exports_, categories, ai_categorization_runs, aiAnalytics, activity_log, partner_activity, partner_notes, pnv_sync_runs, scheduler_state, shopify_app_registrations, shopify_connections, shopify_product_map, shopify_sync_jobs };

module.exports = { seeds, ID, ALICE, BOB, SHOP_A, SHOP_B, SHOP_C, product, external, oid, d, baseConfig, ext, extVariant };
