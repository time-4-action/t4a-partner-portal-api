/** Every read path: catalogue, exports, partner admin, Sources API reads. */
require('../support/env');
require('../support/backend');
const fakes = require('../support/fakes');
fakes.install();
const { suite } = require('../support/scenario');
const { ID, ALICE, BOB, SHOP_A, SHOP_B, product, external, oid } = require('../support/fixtures');

const alice = fakes.user(ALICE.sub, ALICE.email);
const bob = fakes.user(BOB.sub, BOB.email);
const carol = fakes.user('auth0|carol', 'carol@example.com');
const stranger = fakes.user('auth0|stranger', 'stranger@example.com');
const FULL = 'webhook-key';
const admin = 'Bearer admin-token';
const api = (extra = {}) => ({ as: 'Bearer sk_t4a_live', headers: { 'x-shop-domain': SHOP_A }, ...extra });

suite('reads', {
    async 'catalogue lists and lookups'({ http }) {
        await http('GET', '/api/product');
        await http('GET', '/api/export/product', { key: FULL });
        await http('GET', '/api/export/product', { key: 'wrong' });
        for (const id of ['QT', 'QT-71', 'qt-71', 'patrik-qt-wave', 'QT-82', 'OFF', 'NOACT', 'NULLACT', 'UNPUB', 'DUP', '12345', 'nope', 'dup', 'P7-A']) {
            await http('GET', `/api/product/${id}`);
            await http('GET', `/api/product/${id}`, { key: FULL });
        }
        await http('GET', `/api/product/tsv/${ID.setA}`, { as: alice });
        await http('GET', '/api/product/tsv/none', { as: alice });
        for (const set of [ID.setA, ID.setB, 'none']) await http('GET', `/api/product/with-ai-categories?exportId=${set}`, { as: alice });
        await http('GET', '/api/product/with-ai-categories', { as: alice });
    },

    async search({ http }) {
        const terms = ['QT', 'qt', 'QT-71', 'qt-7', '38', '383-čš', '383-ČŠ', 'wave qt', 'patrik  85', 'čoln', 'ČOLN', 'crn', 'ärmel', 'črn xl', '(85) [v2]', 'v2] +', '100%', '%_', '_x', 'RX.', 'RX.1', 'T-Wave a', 'secret', 'SECRET-1',
            'unpub', 'UNPUB-1', 'close out', 'ARCH', 'dup', 'DUP', '12345', '1234', 'nan', 'aeron', 'null', 'undefined', 'a\\b', 'ſ', 'K1', 'İ', 'zz', 'x', ' ', '3830000000055', 'no active', 'numbers 🏄'];
        for (const q of terms) {
            await http('GET', `/api/product/search?q=${encodeURIComponent(q)}`);
            await http('GET', `/api/product/search?q=${encodeURIComponent(q)}&cat=${ID.setA}`, { key: FULL });
        }
        await http('GET', '/api/product/search');
    },

    async 'export files'({ http }) {
        for (const id of [ID.cfgShopify, ID.cfgSimple, ID.cfgInventory, ID.cfgAll, ID.cfgFiltered]) {
            for (const format of ['csv', 'json', 'xml']) await http('GET', `/api/export/custom-export/${id}/${format}?download=true`, { as: alice });
        }
        await http('GET', '/api/export/recharge/xml/all');
    },

    async 'export configurations and access'({ http }) {
        const root = '/api/export/custom-export';
        for (const as of [alice, bob, carol, stranger]) {
            await http('GET', root, { as });
            for (const id of [ID.cfgShopify, ID.cfgSimple, ID.cfgLegacy, ID.cfgAll, ID.cfgInactive, ID.cfgBob]) await http('GET', `${root}/${id}`, { as });
        }
        for (const q of ['active=false', 'preset=shopify', 'preset=nope', 'limit=2', 'limit=0', 'limit=-2', 'limit=x', 'sort=name', 'sort=-name', 'sort=createdAt', 'sort=-createdAt', 'sort=description', 'sort=-owner.email', 'sort=option1Name', 'sort=-_id', 'sort=_id', 'sort=missing', 'sort=isActive', 'sort=filters.minPrice']) {
            await http('GET', `${root}?${q}`, { as: alice });
        }
        await http('GET', `${root}/nope`, { as: alice });
        await http('GET', `${root}/${product(999)}`, { as: alice });
        await http('GET', `${root}/${ID.cfgShopify.toUpperCase()}`, { as: alice });
        await http('GET', `${root}/abcdefghijkl`, { as: alice });
        await http('GET', root);
        await http('GET', `${root}/${ID.cfgShopify}/keys`, { as: alice });
        await http('GET', `${root}/${ID.cfgShopify}/keys`, { as: bob });
        await http('GET', `${root}/${ID.cfgShopify}/access`, { as: alice });
        await http('GET', `${root}/${ID.cfgLegacy}/keys`, { as: stranger });
        await http('GET', `${root}/${ID.cfgLegacy}/access`, { as: stranger });
    },

    async 'export API keys'({ http }) {
        const url = `/api/export/custom-export/${ID.cfgShopify}/json`;
        for (const key of ['pk_live_key', 'pk_revoked', 'pk_unknown', '']) await http('GET', url, { headers: { 'x-api-key': key } });
        await http('GET', `/api/export/custom-export/${ID.cfgSimple}/json`, { headers: { 'x-api-key': 'pk_live_key' } });
    },

    async 'category sets and categories'({ http }) {
        await http('GET', '/api/export/exports', { as: alice });
        for (const id of [ID.setA, ID.setOff, product(999), 'nope']) {
            await http('GET', `/api/export/exports/${id}`, { as: alice });
            await http('GET', `/api/export/exports/${id}/ai-status`, { as: alice });
        }
        await http('GET', '/api/export/categories', { as: alice });
        for (const id of [ID.setA, ID.setB, 'none']) await http('GET', `/api/export/categories/by-export/${id}`, { as: alice });
    },

    async 'own sources'({ http }) {
        const root = '/api/export/external/sources';
        await http('GET', root, { as: alice });
        await http('GET', root, { as: stranger });
        for (const feed of ['feed_p7', 'feed_old', 'feed_other', 'nope']) {
            for (const part of ['', '/activity', '/products']) await http('GET', `${root}/${feed}${part}`, { as: alice });
        }
    },

    async 'store connections'({ http }) {
        const root = '/api/export/shopify';
        for (const as of [alice, bob, stranger]) { await http('GET', `${root}/connections`, { as }); await http('GET', `${root}/status`, { as }); }
        await http('GET', `${root}/pricelists`, { as: alice });
        for (const id of [ID.connA, ID.connB, ID.connC, ID.connGone, product(999), 'nope']) {
            for (const part of ['detail', 'activity', 'activity?limit=1', 'keys']) await http('GET', `${root}/connection/${id}/${part}`, { as: alice });
        }
    },

    async 'partner admin'({ http }) {
        const root = '/api/admin/partners';
        const sorted = (r) => { r.body.partners?.sort((a, b) => (a.ownerSub < b.ownerSub ? -1 : 1)); return r; };
        await http('GET', `${root}/overview`);
        for (const q of ['', `?subs=${encodeURIComponent(ALICE.sub)}`, `?subs=${encodeURIComponent(`${BOB.sub}, auth0|only-login,none`)}`]) {
            await http('GET', `${root}/overview${q}`, { as: admin, sort: sorted });
        }
        for (const sub of [ALICE.sub, BOB.sub, 'auth0|only-login', 'none', 'auth0|carol']) {
            for (const part of ['', '/activity', '/activity?limit=2', '/activity?limit=-5', '/notes']) await http('GET', `${root}/${encodeURIComponent(sub)}${part}`, { as: admin });
        }
        await http('GET', '/api/admin/system/sync', { as: admin });
        await http('GET', '/api/export/health');
    },

    async 'Sources API reads'({ http }) {
        const root = '/api/v1';
        for (const options of [{}, { as: 'Bearer nope' }, { as: 'Bearer sk_t4a_nope' }, { as: 'Bearer sk_t4a_revoked', headers: { 'x-shop-domain': SHOP_A } }, { as: 'Bearer sk_t4a_live' }, api({ headers: { 'x-shop-domain': SHOP_B } })]) await http('GET', `${root}/connection`, options);
        for (const path of ['/connection', '/source-types', '/sources', '/sources/sc_feed', '/sources/none', '/sources/sc_feed/runs', '/sources/sc_feed/runs?limit=1', '/sources/none/runs', '/runs/none', `/runs/${product(999)}`]) await http('GET', root + path, api());
        for (let n = 1; n <= 6; n++) await http('GET', `${root}/runs/${oid(1024 + n)}`, api());
    },

    async 'service reads without a route'({ record }) {
        const categorisation = require('../../src/services/ai/categoryIdentification.service');
        for (const [code, set] of [['QT', ID.setA], ['QT', ID.setB], ['NOACT', ID.setA], ['none', ID.setA]]) record(`category name ${code}`, await categorisation.getCategoryNameForProductCode(code, set));
        const externals = require('../../src/services/external/externalProducts.service');
        record('published', await externals.readPublished('feed_p7'));
        record('count', await externals.countByFeed('feed_p7'));
        record('limited', (await externals.listByFeed('feed_p7', 2)).map((p) => p.code));
        const own = require('../../src/services/external/ownSource.service');
        for (const set of [ID.setA, ID.setB, 'none']) record(`feeds for ${set}`, (await own.listFeedIdsForAiExport(set)).sort());
        record('raw feed', await own.getRawByFeedId('feed_p7'));
        const connections = require('../../src/services/shopify/shopifyConnection.service');
        record('syncable', (await connections.listActiveSyncable()).map((c) => ({ ...c })));
        record('for feed', await connections.listConnectionsForFeed('feed_p7'));
        record('by shop', await connections.findByShopDomain(SHOP_A));
        record('by shop, uninstalled', await connections.findByShopDomain('gone.myshopify.com'));
        record('stale pending', (await connections.findStalePending(new Date(Date.now() - 3600_000))).map((c) => c.shopDomain));
        record('raw', (await connections.findRawByShopDomain(SHOP_B)).length);
        const { supplierFacts } = require('../../src/services/ai/productAutofill.service');
        const conn = await connections.getConnectionWithToken(ID.connA);
        record('supplier facts', await supplierFacts(conn, ['gid://shopify/Product/QT', 'gid://shopify/Product/P7-Z', 'gid://shopify/Product/NEVER', 'gid://shopify/Product/unknown', null]));
        const { buildScope, buildExternalScope } = require('../../src/services/shopify/shopifySync.service');
        const { getExportConfigById } = require('../../src/services/customExport.service');
        for (const id of [ID.cfgShopify, ID.cfgFiltered]) record('scope', await buildScope(await getExportConfigById(id)));
        record('feed scope', await buildExternalScope('feed_p7'));
        record('externals', external(1));
    }
});
