const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const t = require('./support/app');
const { store, api, partner, staff, connection } = t;

const { createApiKey } = require('../src/services/apiKey.service');

before(t.start);
beforeEach(t.reset);
after(t.stop);

const ana = partner('ana');
const ben = partner('ben');
const cara = partner('cara');
const partnersAdmin = partner('pa', { 'https://time-4-action.com/roles': ['export', 'partners-admin'] });

const FILTERS = { stockStatus: 'all', category: 'all', aiExportId: 'all', aiCategory: 'all', minPrice: '', maxPrice: '' };
const key = (keyId) => ({ keyId, name: 'Feed', keyHash: `hash-${keyId}`, createdAt: new Date(), lastUsedAt: null });
const exportDoc = (owner, extra = {}) => ({
    name: 'Export', preset: 'custom', isActive: true, selectedFields: ['sku', 'title'], filters: FILTERS, pricelistPriority: [],
    accessList: [], apiKeys: [], ...(owner === undefined ? {} : { owner: { sub: owner, email: owner && `${owner}@example.com` } }), ...extra
});
const path = (id, rest = '') => `/export/custom-export/${id}${rest}`;
const newExport = { name: 'Mine', preset: 'simple', selectedFields: ['sku'], pricelistPriority: [], filters: FILTERS };

// ─── Exports without an owner ───────────────────────────────────────────────

for (const [label, owner] of [['no owner field', undefined], ['an empty owner', null]]) {
    test(`an export with ${label}: partners read it, only staff change it`, async () => {
        const id = await store.seed('export_configs', exportDoc(owner, { apiKeys: [key('k1')] }));
        await store.seed('products', { code: 'P1', product_name: 'P1', active: true, published: true, child_products: [] });

        assert.equal((await api('GET', path(id), { as: ana })).status, 200);
        assert.equal((await api('GET', path(id, '/json'), { as: ana })).status, 200);
        const list = await api('GET', '/export/custom-export', { as: ana });
        assert.equal(list.body.count, 1);

        const changes = [
            ['PUT', '', { name: 'Renamed' }], ['GET', '/keys'], ['POST', '/keys', { name: 'x' }], ['DELETE', '/keys/k1'],
            ['GET', '/access'], ['POST', '/access', { email: 'x@example.com' }], ['DELETE', '/access/x@example.com'], ['DELETE', '']
        ];
        for (const [method, rest, body] of changes) {
            assert.equal((await api(method, path(id, rest), { as: ana, body })).status, 403, `${method} ${rest}`);
        }
        const [row] = await store.rows('export_configs');
        assert.deepEqual([row.name, row.isActive, row.apiKeys.length, row.accessList.length], ['Export', true, 1, 0]);

        assert.equal((await api('PUT', path(id), { as: staff, body: { name: 'Renamed' } })).status, 200);
        assert.equal((await api('POST', path(id, '/keys'), { as: partnersAdmin, body: { name: 'x' } })).status, 201);
        assert.equal((await api('DELETE', path(id), { as: staff })).status, 200);
    });
}

test('an API key made earlier keeps downloading an export without an owner', async () => {
    const id = await store.seed('export_configs', exportDoc(undefined));
    await store.seed('products', { code: 'P1', product_name: 'P1', active: true, published: true, child_products: [] });
    const { rawKey } = await createApiKey(id, 'Feed');
    for (const format of ['csv', 'json', 'xml']) {
        assert.equal((await api('GET', path(id, `/${format}`), { headers: { 'x-api-key': rawKey } })).status, 200, format);
    }
});

test('an owner still manages the own export; a person it is shared with only reads it', async () => {
    const created = await api('POST', '/export/custom-export', { as: ana, body: newExport });
    assert.equal(created.status, 201, created.text);
    const id = created.body.data._id;
    assert.equal((await api('POST', path(id, '/access'), { as: ana, body: { email: 'ben@example.com' } })).status, 201);
    assert.equal((await api('POST', path(id, '/keys'), { as: ana, body: { name: 'Feed' } })).status, 201);
    assert.equal((await api('PUT', path(id), { as: ana, body: { name: 'New name' } })).body.data.name, 'New name');

    assert.equal((await api('GET', path(id), { as: ben })).status, 200);
    assert.equal((await api('PUT', path(id), { as: ben, body: { name: 'x' } })).status, 403);
    assert.equal((await api('GET', path(id), { as: cara })).status, 403);
    assert.equal((await api('DELETE', path(id), { as: ana })).status, 200);
});

// ─── What an answer holds ───────────────────────────────────────────────────

const SECRETS = /keyHash|hash-k1|appClientSecretEnc|claimTokenHash|accessTokenEnc|refreshTokenEnc|startedBy/;

test('who an export is shared with and its keys are shown to the owner and staff only, never a key hash', async () => {
    const id = await store.seed('export_configs', exportDoc('ana', { accessList: [{ email: 'ben@example.com', sub: 'ben' }], apiKeys: [key('k1')] }));
    const free = await store.seed('export_configs', exportDoc(undefined, { accessList: [{ email: 'x@example.com', sub: null }], apiKeys: [key('k1')] }));

    for (const res of [await api('GET', path(id), { as: ana }), await api('PUT', path(id), { as: ana, body: { description: 'd' } })]) {
        assert.equal(res.body.data.accessList[0].email, 'ben@example.com');
        assert.equal(res.body.data.apiKeys[0].keyId, 'k1');
        assert.doesNotMatch(res.text, SECRETS);
    }
    const mine = await api('GET', '/export/custom-export', { as: ana });
    assert.equal(mine.body.data.find((c) => c._id === id).apiKeys.length, 1);
    assert.doesNotMatch(mine.text, SECRETS);

    for (const [config, who] of [[id, ben], [free, ana]]) {
        const res = await api('GET', path(config), { as: who });
        assert.equal(res.body.data.name, 'Export');
        assert.deepEqual([res.body.data.accessList, res.body.data.apiKeys], [undefined, undefined]);
    }
    const shared = await api('GET', '/export/custom-export', { as: ben });
    assert.equal(shared.body.count, 2);
    assert.doesNotMatch(shared.text, /accessList|apiKeys/);

    const seen = await api('GET', path(free), { as: staff });
    assert.equal(seen.body.data.apiKeys[0].keyId, 'k1');
    assert.doesNotMatch(seen.text, SECRETS);
});

test('stores are answered without a secret, to their owner and in the admin API', async () => {
    const id = await store.seed('shopify_connections', connection('ana', 'ana-shop.myshopify.com', {
        authMethod: 'custom_oauth', appClientId: 'own-app', appClientSecretEnc: 'enc', claimTokenHash: 'claim', startedBy: 'ana', apiKeys: [key('k1')]
    }));
    const headers = { authorization: 'Bearer admin-token' };
    const answers = [
        await api('GET', '/export/shopify/connections', { as: ana }),
        await api('PUT', `/export/shopify/connection/${id}/config`, { as: ana, body: { displayName: 'x' } }),
        await api('GET', '/admin/partners/ana', { headers })
    ];
    for (const res of answers) {
        assert.equal(res.status, 200, res.text);
        assert.match(res.text, /ana-shop/);
        assert.match(res.text, /"keyId":"k1"/);
        assert.doesNotMatch(res.text, SECRETS);
    }
});

// ─── Category sets ──────────────────────────────────────────────────────────

const SET = new ObjectId().toString();
const mark = (extra = {}) => ({ exportId: SET, categoryId: 'c1', categoryName: 'Sails', ...extra });

async function seedSet() {
    await store.seed('exports', { _id: SET, name: 'Shop', aiCategorizationEnabled: true, roles: [], users: [] });
    await store.seed('own_sources',
        { ownerSub: 'ana', feedId: 'feed_ana', status: 'active', brand: 'Ana', aiCategorization: { enabled: true, exportIds: [SET] } },
        { ownerSub: 'ben', feedId: 'feed_ben', status: 'active', brand: 'Ben', aiCategorization: { enabled: true, exportIds: [SET] } });
    return {
        patrik: await store.seed('products', { code: 'CAT-1', product_name: 'Board', active: true, ai_categories: [mark()] }),
        ana: await store.seed('external_products', { feedId: 'feed_ana', ownerSub: 'ana', code: 'ANA-1', product_name: 'Ana fin', active: true, ai_categories: [mark()] }),
        ben: await store.seed('external_products', { feedId: 'feed_ben', ownerSub: 'ben', code: 'BEN-1', product_name: 'Ben fin', active: true, ai_categories: [mark()] })
    };
}
const marksOf = async (collection, code) => (await store.rows(collection, { code }))[0].ai_categories;

test('a set lists the shared catalogue and the products of the own feeds; staff see every feed', async () => {
    await seedSet();
    const codes = async (as) => (await api('GET', `/product/with-ai-categories?exportId=${SET}`, { as })).body.data.map((p) => p.code).sort();
    assert.deepEqual(await codes(ana), ['ANA-1', 'CAT-1']);
    assert.deepEqual(await codes(ben), ['BEN-1', 'CAT-1']);
    assert.deepEqual(await codes(cara), ['CAT-1']);
    assert.deepEqual(await codes(staff), ['ANA-1', 'BEN-1', 'CAT-1']);
});

test('a category is set and removed on the catalogue and on own feed products only', async () => {
    const ids = await seedSet();
    const set = (as, id) => api('PUT', `/product/${id}/ai-category`, { as, body: { exportId: SET, categoryId: 'c2', categoryName: 'Fins' } });
    const remove = (as, id) => api('DELETE', `/product/${id}/ai-category/${SET}`, { as });

    assert.equal((await set(ana, ids.patrik)).status, 200);
    assert.equal((await set(ana, ids.ana)).status, 200);
    assert.equal((await marksOf('external_products', 'ANA-1'))[0].categoryName, 'Fins');
    assert.equal((await set(ana, ids.ben)).status, 404);
    assert.equal((await remove(ana, ids.ben)).status, 404);
    assert.equal((await marksOf('external_products', 'BEN-1'))[0].categoryName, 'Sails');

    assert.equal((await remove(ana, ids.ana)).status, 200);
    assert.equal((await marksOf('external_products', 'ANA-1')).length, 0);
    assert.equal((await set(staff, ids.ben)).status, 200);
});

test('clearing a set leaves the products of other accounts\' feeds as they are', async () => {
    await seedSet();
    assert.equal((await api('DELETE', `/product/ai-categories/export/${SET}`, { as: ana })).status, 200);
    assert.equal((await marksOf('products', 'CAT-1')).length, 0);
    assert.equal((await marksOf('external_products', 'ANA-1')).length, 0);
    assert.equal((await marksOf('external_products', 'BEN-1')).length, 1);
});

test('the progress of a set names the own feeds only', async () => {
    await seedSet();
    const at = new Date();
    await store.seed('ai_categorization_runs', ...['feed_ana', 'feed_ben'].map((feedId) => ({ exportId: `${SET}:${feedId}`, feedId, status: 'done', startedAt: at })));
    const seen = async (as) => (await api('GET', `/export/exports/${SET}/ai-status`, { as })).text;
    assert.doesNotMatch(await seen(ana), /feed_ben/);
    assert.match(await seen(ana), /feed_ana/);
    assert.match(await seen(staff), /feed_ben/);
});
