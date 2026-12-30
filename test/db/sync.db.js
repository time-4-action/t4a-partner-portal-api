/**
 * The Shopify push, end to end against an in-memory store: which products, prices, stock and tags
 * go out, and what is remembered about them. `outbound` in the golden file is the exact list of
 * mutations a live store would have received.
 */
require('../support/env');
require('../support/backend');
const fakes = require('../support/fakes');
fakes.install();
const { suite } = require('../support/scenario');
const { ID, ALICE, SHOP_A, SHOP_B, SHOP_C, baseConfig } = require('../support/fixtures');

const alice = fakes.user(ALICE.sub, ALICE.email);
const api = (extra = {}) => ({ as: 'Bearer sk_t4a_live', headers: { 'x-shop-domain': SHOP_A }, ...extra });

/** The store as it looks after an earlier run: QT and P7-Z listed, P7-M deleted by the merchant. */
function fillStore(shop) {
    const store = fakes.store(shop);
    store.addProduct('QT', { title: 'Old title', tags: ['mine', 'Windsurf'], options: [{ name: 'Size', values: ['71', '77'] }], variants: [{ sku: 'QT-71', price: '1.00' }, { sku: 'QT-77', price: '2.00', compareAtPrice: '9.00' }] });
    store.addProduct('P7-Z', { title: 'zeta', variants: [{ sku: 'P7-Z-1', price: '5.00' }] });
    store.addProduct('NEVER', { variants: [{ sku: 'NEVER-1' }] });
    // Not mapped yet: matched by SKU, by barcode, and an untracked variant.
    store.addProduct('NOACT', { title: 'No active flag', variants: [{ sku: 'NOACT' }] });
    store.addProduct('BYBAR', { title: 'By barcode', variants: [{ sku: 'other-sku', barcode: '3812COLN-Š' }, { sku: 'x', barcode: '383-ČŠ' }] });
    store.addProduct('LOWER', { title: 'untracked', variants: [{ sku: 'LOWER', tracked: false }] });
    return store;
}

suite('sync', {
    async 'manual run with two sources, twice'({ http, record, settled }) {
        fillStore(SHOP_A);
        await http('POST', `/api/export/shopify/connection/${ID.connA}/sync`, { as: alice });
        await settled();
        await http('GET', `/api/export/shopify/connection/${ID.connA}/activity`, { as: alice });
        const first = fakes.outbound.length;
        await http('POST', `/api/export/shopify/connection/${ID.connA}/sync`, { as: alice });
        await settled();
        record('mutations', { first, second: fakes.outbound.length - first });
        await http('GET', '/api/v1/sources', api());
        await http('GET', '/api/v1/sources/sc_feed/runs', api());
    },

    async 'recreating products the merchant deleted'({ http, settled }) {
        fillStore(SHOP_A);
        await http('POST', `/api/export/shopify/connection/${ID.connA}/recreate`, { as: alice, body: { parentCodes: ['P7-A'] } });
        await http('POST', `/api/export/shopify/connection/${ID.connA}/sync`, { as: alice });
        await settled();
    },

    async 'one source through the Sources API'({ http, call, record, settled }) {
        fillStore(SHOP_A);
        const root = '/api/v1/sources';
        const made = record('created', await call('POST', root, api({ body: { kind: `export_config:${ID.cfgShopify}`, name: 'Simple', values: { locationId: 'gid://shopify/Location/1', ownership: 'portal_authoritative', syncPrices: true, pricelistPriority: 'RRP 2025, RRP 2026', compareAtPricelist: 'RRP 2026', rounding_enabled: true, rounding_step: '1', rounding_offset: '0,99' } } })));
        await http('POST', root, api({ body: { kind: 'export_config:none', name: 'x' } }));
        await http('POST', root, api({ body: { kind: `export_config:${ID.cfgShopify}`, name: ' ' } }));
        await http('POST', root, api({ body: { kind: 'own_source:feed_p7', name: 'Feed', values: { locationId: 'nope' } } }));
        const kinds = await call('GET', '/api/v1/source-types', api());
        record('kinds', kinds.body.types.map((t) => t.kind));
        const id = made.body.source?.id;
        record('patched', await call('PATCH', `${root}/${id}`, api({ body: { name: 'Renamed', values: { priceFactor: 2, titlePrefix: '{vendor} |' } } })));
        const run = record('run', await call('POST', `${root}/${id}/runs`, api()));
        await settled();
        record('run detail', await call('GET', `/api/v1/runs/${run.body.run?.id}`, api()));
        record('switched off', await call('PATCH', `${root}/${id}`, api({ body: { enabled: false } })));
        record('refused', await call('POST', `${root}/${id}/runs`, api()));
        record('deleted', await call('DELETE', `${root}/${id}`, api()));
        await http('GET', root, api());
    },

    async 'every store after a catalogue refresh, with token refresh'({ http, settled }) {
        for (const shop of [SHOP_A, SHOP_B, SHOP_C]) fillStore(shop);
        await http('POST', '/api/export/webhooks/sync/shopify', { key: 'webhook-key' });
        await settled();
    },

    async 'price, sale and image settings'({ http, record, settled }) {
        const connections = require('../../src/services/shopify/shopifyConnection.service');
        const { startStockSync } = require('../../src/services/shopify/shopifySync.service');
        const variants = [
            { ownership: 'portal_authoritative', syncPrices: true, syncTags: true, syncDescriptions: true, syncImages: true, priceVatMode: 'exclusive', priceFields: 'price_only', existingSalePolicy: 'leave' },
            { ownership: 'portal_authoritative', syncPrices: true, compareAtPricelist: 'RRP 2025', priceFields: 'compare_at_only', existingSalePolicy: 'price_only', futureDatedGuard: false, pricelistPriority: [{ name: 'RRP 2040', enabled: true, priority: 0 }, { name: 'RRP 2025', enabled: true, priority: 1 }] },
            { ownership: 'create_then_handoff', syncPrices: true, syncImages: true, publicationIds: ['gid://shopify/Publication/11'], stockAllLocations: false },
            { ownership: 'stock_only', syncStock: false }
        ];
        fillStore(SHOP_B);
        for (const [i, config] of variants.entries()) {
            await connections.updateConnectionConfig(ID.connB, { config: { scopes: [{ id: `sc_v${i}`, type: 'export_config', ...baseConfig, exportConfigId: i === 2 ? ID.cfgAll : ID.cfgSimple, locationId: 'gid://shopify/Location/1', ...config }] } });
            const from = fakes.outbound.length;
            await startStockSync(ID.connB);
            await settled();
            record(`mutations ${i}`, fakes.outbound.length - from);
        }
        await http('GET', `/api/export/shopify/connection/${ID.connB}/activity`, { as: alice });
    },

    async 'runs that cannot start or find nothing'({ http, record, settled }) {
        const connections = require('../../src/services/shopify/shopifyConnection.service');
        const { startStockSync } = require('../../src/services/shopify/shopifySync.service');
        for (const id of [ID.connGone, ID.connPending, ID.connCustom, 'nope', ID.setA]) record(id, await startStockSync(id).then(() => 'started', (e) => ({ code: e.code, message: e.message })));
        for (const scopes of [[{ id: 'sc_1', type: 'export_config', exportConfigId: ID.cfgInactive, locationId: 'l' }], [{ id: 'sc_2', type: 'own_source', feedId: 'feed_old', locationId: 'gid://shopify/Location/1' }], [{ id: 'sc_3', type: 'own_source', feedId: 'feed_p7' }], []]) {
            await connections.updateConnectionConfig(ID.connB, { config: { scopes, exportConfigId: null } });
            record('start', await startStockSync(ID.connB).then((j) => j.status, (e) => ({ code: e.code, message: e.message })));
            await settled();
        }
        await http('GET', `/api/export/shopify/connection/${ID.connB}/activity`, { as: alice });
    },

    async 'feed categorised during a run'({ http, record, settled }) {
        const own = require('../../src/services/external/ownSource.service');
        await own.updateSource('feed_p7', { aiCategorization: { enabled: true, exportIds: [ID.setB, ID.setA] } });
        fakes.world.ai = (request) => {
            const [category] = JSON.parse(/from this list: (\[.*?\])\.\n/s.exec(request.system[0].text)[1]);
            const products = JSON.parse(request.messages[0].content.replace('Categorize these products: ', ''));
            return { results: products.map((p) => ({ code: p.code, catId: category.id })) };
        };
        fillStore(SHOP_A);
        const { startStockSync, syncConnectionsForFeed } = require('../../src/services/shopify/shopifySync.service');
        await startStockSync(ID.connA);
        record('second run at once', await startStockSync(ID.connA).catch((e) => e.code));
        await settled();
        record('started', (await syncConnectionsForFeed('feed_p7')).map((r) => r.shop));
        await settled();
        await http('GET', '/api/export/exports/none/ai-status', { as: alice });
    },

    async 'AI answers over the Sources API'({ http }) {
        fakes.world.ai = (request) => ({ results: [{ code: 'QT', categoryId: 'c1', confidence: 0.9 }], values: [], prompt: request.messages[0].content.length });
        await http('POST', '/api/v1/ai/categorize', api({ body: { categories: [{ id: 'c1', label: 'Boards' }], products: [{ code: 'QT', name: 'Board', shopifyProductId: 'gid://shopify/Product/QT' }] } }));
        await http('POST', '/api/v1/ai/categorize', api({ body: { products: [] } }));
        await http('POST', '/api/v1/ai/extract-attributes', api({ body: { product: { code: 'QT', name: 'Board', shopifyProductId: 'gid://shopify/Product/QT' }, attributes: [{ id: 'volume', name: 'Volume', format: 'integer' }] } }));
        fakes.world.ai = null;
        await http('POST', '/api/v1/ai/categorize', api({ body: { categories: [{ id: 'c1', label: 'Boards' }], products: [{ code: 'QT', name: 'Board' }] } }));
    }
});
