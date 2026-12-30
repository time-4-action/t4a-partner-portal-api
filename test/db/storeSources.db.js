const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const t = require('../support/app');
const { store, sent, skus, api, partner, connection, LOCATION } = t;

const sync = require('../../src/services/shopify/shopifySync.service');
const queue = require('../../src/services/shopify/shopifyQueue.service');

before(t.start);
beforeEach(t.reset);
after(t.stop);

const SHOP = 'ana-shop.myshopify.com';
const feedOf = (ownerSub, feedId) => ({ ownerSub, feedId, brand: feedId, status: 'active', feed: { url: 'https://feeds.example.test' }, schedule: {} });
const product = (sku, extra = {}) => ({ code: `P-${sku}`, product_name: sku, active: true, published: true, child_products: [{ code: sku, stock_amount: 5, published: true }], ...extra });
const NO_FILTERS = { stockStatus: 'all', category: 'all', aiExportId: 'all', aiCategory: 'all', minPrice: '', maxPrice: '' };
const exportOf = (ownerSub, extra = {}) => ({ name: 'Export', preset: 'shopify', isActive: true, filters: NO_FILTERS, pricelistPriority: [], accessList: [], apiKeys: [], ...(ownerSub === undefined ? {} : { owner: { sub: ownerSub, email: `${ownerSub}@example.com` } }), ...extra });
const feedScope = (feedId, extra = {}) => ({ type: 'own_source', feedId, locationId: LOCATION, ownership: 'stock_only', ...extra });
const exportScope = (exportConfigId, extra = {}) => ({ type: 'export_config', exportConfigId, locationId: LOCATION, ownership: 'stock_only', ...extra });

const save = (id, config, as = partner('ana')) => api('PUT', `/export/shopify/connection/${id}/config`, { as, body: { config } });

/** Runs the store's sync to its end and returns the recorded run. */
async function run(id, opts) {
    const job = await sync.startStockSync(id, opts);
    while (queue.isBusy(SHOP)) await new Promise((r) => setTimeout(r, 5));
    return (await store.rows('shopify_sync_jobs')).find((j) => j._id.toString() === job._id.toString());
}
const stockSent = () => sent.filter((s) => s.op.startsWith('Inventory')).map((s) => [s.variables.inventoryItemId?.split('/').pop(), s.variables.available]);

async function seedFeeds() {
    await store.seed('own_sources', feedOf('ana', 'feed_ana'), feedOf('ben', 'feed_ben'));
    await store.seed('external_products', product('ANA-1', { feedId: 'feed_ana', ownerSub: 'ana' }), product('BEN-1', { feedId: 'feed_ben', ownerSub: 'ben' }));
    ['ANA-1', 'BEN-1', 'CAT-1'].forEach((s) => skus.add(s));
}

// ─── Saving ─────────────────────────────────────────────────────────────────

test('an account can add its own feed to its store', async () => {
    await seedFeeds();
    const id = await store.seed('shopify_connections', connection('ana', SHOP));
    const res = await save(id, { scopes: [feedScope('feed_ana')] });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.config.scopes[0].feedId, 'feed_ana');
});

test('a feed of another account is refused in every shape of the config', async () => {
    await seedFeeds();
    const id = await store.seed('shopify_connections', connection('ana', SHOP));
    for (const config of [
        { scopes: [feedScope('feed_ben')] },
        { scopes: [feedScope('feed_ana'), feedScope('feed_ben', { enabled: false })] },
        { scope: { type: 'own_source', feedId: 'feed_ben' } },
        { scopes: [feedScope({ $ne: null })] }
    ]) {
        const res = await save(id, config);
        assert.equal(res.status, 403, JSON.stringify(config));
        assert.equal(res.body.code, 'FORBIDDEN');
    }
    const [row] = await store.rows('shopify_connections');
    assert.equal(row.config.scopes, undefined);
    assert.equal(row.config.scope, undefined);
});

test('exports: own, shared by id or email and ownerless ones are accepted, others refused', async () => {
    const id = await store.seed('shopify_connections', connection('ana', SHOP));
    const allowed = [
        exportOf('ana'),
        exportOf('ben', { accessList: [{ email: 'x@example.com', sub: 'ana' }] }),
        exportOf('ben', { accessList: [{ email: 'ana@example.com', sub: null }] }),
        exportOf(undefined),
        exportOf(null)
    ];
    for (const doc of allowed) {
        const exportId = await store.seed('export_configs', doc);
        assert.equal((await save(id, { scopes: [exportScope(exportId)] })).status, 200, JSON.stringify(doc));
    }
    const other = await store.seed('export_configs', exportOf('ben', { accessList: [{ email: 'cara@example.com', sub: null }] }));
    assert.equal((await save(id, { scopes: [exportScope(other)] })).status, 403);
    assert.equal((await save(id, { exportConfigId: other })).status, 403);
    assert.equal((await save(id, { scope: { type: 'export_config', exportConfigId: other } })).status, 403);
});

test('a source the store already has can still be switched off, saved with others and removed', async () => {
    await seedFeeds();
    const id = await store.seed('shopify_connections', connection('ana', SHOP, {
        config: { scopes: [feedScope('feed_ben', { id: 'a' }), feedScope('feed_ana', { id: 'b' })] }
    }));
    assert.equal((await save(id, { scopes: [feedScope('feed_ben', { id: 'a', enabled: false }), feedScope('feed_ana', { id: 'b' })] })).status, 200);
    const removed = await save(id, { scopes: [feedScope('feed_ana', { id: 'b' })] });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.data.config.scopes.length, 1);
    assert.equal((await save(id, { scopes: [feedScope('feed_ben')] })).status, 403, 'and not added again');
});

test('settings without sources save as before', async () => {
    const id = await store.seed('shopify_connections', connection('ana', SHOP));
    const res = await api('PUT', `/export/shopify/connection/${id}/config`, { as: partner('ana'), body: { displayName: 'My shop', config: { syncPrices: true } } });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.displayName, 'My shop');
    assert.equal(res.body.data.config.syncPrices, true);
});

// ─── Running ────────────────────────────────────────────────────────────────

test('a run pushes the stock of the account\'s own feed and export', async () => {
    await seedFeeds();
    await store.seed('products', product('CAT-1'));
    const exportId = await store.seed('export_configs', exportOf('ana'));
    const id = await store.seed('shopify_connections', connection('ana', SHOP, { config: { scopes: [feedScope('feed_ana'), exportScope(exportId)] } }));
    const job = await run(id);
    assert.equal(job.status, 'done');
    assert.equal(job.error, null);
    assert.equal(job.counts.pushed, 2);
    assert.deepEqual(stockSent().sort(), [['ANA-1', 5], ['CAT-1', 5]]);
});

test('a run pushes an ownerless export and one shared with the account', async () => {
    await store.seed('products', product('CAT-1'));
    skus.add('CAT-1');
    for (const doc of [
        exportOf(undefined),
        exportOf('ben', { accessList: [{ email: 'old@example.com', sub: 'ana' }] }),
        exportOf('ben', { accessList: [{ email: 'ana@example.com', sub: null }] })
    ]) {
        await store.clear();
        await store.seed('products', product('CAT-1'));
        const exportId = await store.seed('export_configs', doc);
        const id = await store.seed('shopify_connections', connection('ana', SHOP, { config: { exportConfigId: exportId } }));
        const job = await run(id);
        assert.equal(job.status, 'done', JSON.stringify(doc));
        assert.equal(job.counts.pushed, 1);
    }
});

test('an export shared by email runs when only the login record knows the email', async () => {
    await store.seed('products', product('CAT-1'));
    skus.add('CAT-1');
    const exportId = await store.seed('export_configs', exportOf('ben', { accessList: [{ email: 'ana@example.com', sub: null }] }));
    await store.seed('partner_activity', { ownerSub: 'ana', email: 'ana@example.com' });
    const id = await store.seed('shopify_connections', connection('ana', SHOP, { ownerEmail: null, config: { scopes: [exportScope(exportId)] } }));
    assert.equal((await run(id)).status, 'done');
});

for (const trigger of ['manual', 'pnv', 'feed']) {
    test(`a stored source of another account stops the whole run before anything is sent (${trigger})`, async () => {
        await seedFeeds();
        const id = await store.seed('shopify_connections', connection('ana', SHOP, {
            config: { ownership: 'portal_authoritative', syncNewProducts: true, scopes: [feedScope('feed_ana'), feedScope('feed_ben')] }
        }));
        await store.seed('shopify_product_map', { connectionId: 'other', sku: 'ANA-1', state: 'synced' });
        let job;
        if (trigger === 'manual') job = await run(id);
        else {
            await (trigger === 'pnv' ? sync.syncAllConnections({ trigger }) : sync.syncConnectionsForFeed('feed_ben', { trigger }));
            while (queue.isBusy(SHOP)) await new Promise((r) => setTimeout(r, 5));
            [job] = await store.rows('shopify_sync_jobs');
        }
        assert.equal(job.status, 'failed');
        assert.match(job.error, /no access to: feed feed_ben/);
        assert.equal(job.counts.inScope, 0);
        assert.deepEqual(sent, []);
        assert.equal((await store.rows('shopify_product_map')).length, 1);
        const [conn] = await store.rows('shopify_connections');
        assert.equal(conn.lastSyncStatus, 'failed');
        assert.equal(conn.status, 'active');
    });
}

test('a run stops when access to an export was taken back', async () => {
    await store.seed('products', product('CAT-1'));
    skus.add('CAT-1');
    const exportId = await store.seed('export_configs', exportOf('ben'));
    const id = await store.seed('shopify_connections', connection('ana', SHOP, { config: { scopes: [exportScope(exportId)] } }));
    const job = await run(id);
    assert.equal(job.status, 'failed');
    assert.match(job.error, /no access/);
    assert.deepEqual(sent, []);
});

test('a source that is switched off, or no longer exists, does not stop the others', async () => {
    await seedFeeds();
    const gone = await store.seed('export_configs', exportOf('ben', { isActive: false }));
    const id = await store.seed('shopify_connections', connection('ana', SHOP, {
        config: { scopes: [feedScope('feed_ana'), feedScope('feed_ben', { enabled: false }), feedScope('feed_deleted'), exportScope(gone)] }
    }));
    const job = await run(id);
    assert.equal(job.counts.pushed, 1);
    assert.deepEqual(stockSent(), [['ANA-1', 5]]);
    assert.match(job.errors[0].error, /no longer exists/);
});

test('products left behind by a deleted feed of another account are not pushed', async () => {
    await store.seed('external_products', product('BEN-1', { feedId: 'feed_gone', ownerSub: 'ben' }));
    skus.add('BEN-1');
    const id = await store.seed('shopify_connections', connection('ana', SHOP, { config: { scopes: [feedScope('feed_gone')] } }));
    assert.equal((await run(id)).status, 'failed');
    assert.deepEqual(sent, []);
});

// ─── The Sources API ────────────────────────────────────────────────────────

test('the Sources API works for the store\'s own sources and shows nothing of another account\'s feed', async () => {
    await seedFeeds();
    const id = await store.seed('shopify_connections', connection('ana', SHOP, {
        config: { scopes: [feedScope('feed_ana', { id: 'sc_own' }), feedScope('feed_ben', { id: 'sc_other' })] }
    }));
    const { rawKey } = await require('../../src/services/shopify/connectionApiKey.service').createConnectionApiKey(id, 'Hub');
    const headers = { authorization: `Bearer ${rawKey}`, 'x-shop-domain': SHOP };
    const own = await api('GET', '/v1/sources/sc_own', { headers });
    assert.equal(own.status, 200);
    assert.match(own.text, /ANA-1/);
    const other = await api('GET', '/v1/sources/sc_other', { headers });
    assert.equal(other.status, 200);
    assert.doesNotMatch(other.text, /BEN-1/);
    const off = await fetchPatch('/v1/sources/sc_other', { enabled: false }, headers);
    assert.equal(off.status, 200);
    assert.equal((await run(id)).status, 'done');
    const created = await api('POST', '/v1/sources', { headers, body: { kind: 'own_source:feed_ben', name: 'x', values: { locationId: LOCATION } } });
    assert.equal(created.status, 422);
});
const fetchPatch = (path, body, headers) => api('PATCH', path, { body, headers });

test('product facts for the Sources API come from the store\'s own feeds and the catalogue', async () => {
    const { supplierFacts } = require('../../src/services/ai/productAutofill.service');
    await seedFeeds();
    const id = await store.seed('shopify_connections', connection('ana', SHOP, { config: { scopes: [feedScope('feed_ana'), feedScope('feed_ben')] } }));
    const [conn] = await store.rows('shopify_connections');
    await store.seed('shopify_product_map', ...['ANA-1', 'BEN-1'].map((sku) => ({ connectionId: conn._id, sku, parentCode: `P-${sku}`, shopifyProductId: sku })));
    const facts = await supplierFacts({ ...conn, _id: id }, ['ANA-1', 'BEN-1']);
    assert.deepEqual([...facts.keys()], ['ANA-1']);
    assert.equal(facts.get('ANA-1').supplier_name, 'ANA-1');
});
