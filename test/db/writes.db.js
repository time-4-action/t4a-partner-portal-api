/** Everything that changes data over HTTP or from a scheduler, without the Shopify push itself. */
require('../support/env');
const backend = require('../support/backend');
const fakes = require('../support/fakes');
fakes.install();
const { suite, sleep, hmacOf } = require('../support/scenario');
const { ID, ALICE, BOB, SHOP_A, SHOP_B, product, external } = require('../support/fixtures');
const crypto = require('node:crypto');

const alice = fakes.user(ALICE.sub, ALICE.email);
const bob = fakes.user(BOB.sub, BOB.email);
const stranger = fakes.user('auth0|stranger', 'stranger@example.com');
const admin = 'Bearer admin-token';
const FULL = 'webhook-key';
const { world } = fakes;

const feedJson = (products, extra = {}) => ({ schemaVersion: '1.0', brand: 'Point-7', currency: 'EUR', generatedAt: new Date().toISOString(), products, ...extra });
const feedProduct = (externalId, extra = {}) => ({
    externalId, name: `Sail ${externalId}`, descriptionHtml: '<p onclick="x()">Sail</p>', vendor: 'Point-7', productType: 'Sails', status: 'active', tags: ['sail'], categoryPaths: ['Windsurf / Sails'],
    images: [{ src: 'https://cdn.example.test/a.jpg', alt: 'A' }],
    variants: [{ sku: `${externalId}-50`, barcode: '383000000001', option1: '5.0', stock: 3, price: { amount: 899, vat: 22, taxMode: 'gross' } }, { sku: `${externalId}-55`, stock: 0, price: { amount: 949, vat: 22, taxMode: 'net' } }], ...extra
});
const pickFirst = (request) => {
    const categories = JSON.parse(/from this list: (\[.*?\])\.\n/s.exec(request.system[0].text)[1]);
    const products = JSON.parse(request.messages[0].content.replace('Categorize these products: ', ''));
    return { results: [...products.map((p, i) => ({ code: p.code, catId: categories[i % categories.length].id })), { code: 'QT', catId: 'unknown' }, { code: 'made-up', catId: categories[0].id }] };
};

suite('writes', {
    async 'categories and category sets'({ http, call, record }) {
        const root = '/api/export/categories';
        await http('POST', root, { as: alice, body: { exportId: ID.setA, label: '  New  ' } });
        await http('POST', root, { as: alice, body: { exportId: ID.setA } });
        await http('POST', `${root}/import`, { as: alice, body: { exportId: ID.setB, categories: [{ label: 'One' }, { label: ' ' }, null, { label: 'Two / Three' }] } });
        await http('POST', `${root}/import`, { as: alice, body: { exportId: ID.setB, categories: [{}] } });
        await http('PUT', `${root}/${ID.catFoil}`, { as: alice, body: { label: ' Foils 2 ' } });
        await http('PUT', `${root}/${product(999)}`, { as: alice, body: { label: 'x' } });
        await http('PUT', `${root}/nope`, { as: alice, body: { label: 'x' } });
        await http('DELETE', `${root}/${ID.catLower}`, { as: alice });
        await http('DELETE', `${root}/${ID.catLower}`, { as: alice });
        await http('DELETE', `${root}/nope`, { as: alice });
        await http('DELETE', `${root}/by-export/${ID.setB}`, { as: alice });
        await http('DELETE', `${root}/by-export/none`, { as: alice });
        await http('GET', `${root}/by-export/${ID.setA}`, { as: alice });
        const sets = '/api/export/exports';
        const made = await call('POST', sets, { as: alice, body: { name: ' Fresh ', aiCategorizationEnabled: true } });
        record('created set', made);
        await http('POST', sets, { as: alice, body: { name: 'Nulls', description: null, roles: null, users: ['a'] } });
        await http('POST', sets, { as: alice, body: { name: ' ' } });
        await http('PUT', `${sets}/${ID.setA}`, { as: alice, body: { description: null, aiCategorizationEnabled: false, extra: 1 } });
        await http('PUT', `${sets}/${ID.setB}`, { as: alice, body: { name: 'B', roles: ['r'], users: [] } });
        await http('PUT', `${sets}/${ID.setB}`, { as: alice, body: {} });
        await http('PUT', `${sets}/${product(999)}`, { as: alice, body: { name: 'x' } });
        await http('DELETE', `${sets}/${ID.setOff}`, { as: alice });
        await http('DELETE', `${sets}/${ID.setOff}`, { as: alice });
        await http('DELETE', `${sets}/nope`, { as: alice });
        await http('GET', sets, { as: alice });
    },

    async 'AI category on a product'({ http }) {
        const root = '/api/product';
        const body = { exportId: ID.setA, categoryId: ID.catFoil, categoryName: 'Foils' };
        for (const id of [product(1), product(2), product(3), product(17), external(1), product(999), 'nope']) await http('PUT', `${root}/${id}/ai-category`, { as: alice, body });
        await http('PUT', `${root}/${product(1)}/ai-category`, { as: alice, body: { exportId: ID.setA } });
        for (const id of [product(17), product(6), external(3), product(999), 'nope']) await http('DELETE', `${root}/${id}/ai-category/${ID.setA}`, { as: alice });
        await http('DELETE', `${root}/ai-categories/export/${ID.setB}`, { as: alice });
        await http('DELETE', `${root}/ai-categories/export/none`, { as: alice });
        await http('GET', `${root}/with-ai-categories?exportId=${ID.setA}`, { as: alice });
    },

    async 'export configurations'({ http, call, record }) {
        const root = '/api/export/custom-export';
        const valid = { name: ' New export ', preset: 'simple', selectedFields: ['sku'], pricelistPriority: [{ name: 'RRP 2025' }, { name: 'X', enabled: false, priority: 7 }], filters: { search: 'q', showNew: 1 } };
        const made = record('created', await call('POST', root, { as: alice, body: valid }));
        const id = made.body.data._id;
        await http('POST', root, { as: alice, body: valid });
        await http('POST', root, { as: bob, body: valid });
        await http('POST', root, { as: alice, body: { ...valid, name: 'Alice deleted' } });
        await http('POST', root, { as: alice, body: { name: '', preset: 'zz', selectedFields: [], pricelistPriority: 1 } });
        record('update', await call('PUT', `${root}/${id}`, { as: alice, body: { name: 'Renamed', description: ' d ', filters: { minPrice: '5' }, aiLeafMode: {}, option1Name: ' ', inventoryLocationName: 'L' } }));
        record('update by another', await call('PUT', `${root}/${id}`, { as: bob, body: { name: 'Mine' } }));
        await http('PUT', `${root}/${ID.cfgShopify}`, { as: alice, body: { name: 'alice simple' } });
        await http('PUT', `${root}/${ID.cfgShopify}`, { as: alice, body: { name: 'ALICE simple', selectedFields: ['sku', 'price'], pricelistPriority: [], preset: 'detailed' } });
        await http('PUT', `${root}/${ID.cfgLegacy}`, { as: stranger, body: { name: 'Every field' } });
        await http('PUT', `${root}/${ID.cfgLegacy}`, { as: stranger, body: { description: '' } });
        await http('PUT', `${root}/${ID.cfgBob}`, { as: alice, body: { name: 'x' } });
        record('delete', await call('DELETE', `${root}/${id}`, { as: alice }));
        record('delete again', await call('DELETE', `${root}/${id}`, { as: alice }));
        await http('DELETE', `${root}/${ID.cfgInventory}?hard=true`, { as: alice });
        await http('DELETE', `${root}/${ID.cfgInventory}?hard=true`, { as: alice });
        await http('GET', root, { as: alice });
    },

    async 'export keys and sharing'({ http, call, record }) {
        const root = `/api/export/custom-export/${ID.cfgSimple}`;
        const made = record('key', await call('POST', `${root}/keys`, { as: alice, body: { name: 'Robot' } }));
        await http('POST', `${root}/keys`, { as: alice, body: {} });
        record('used', await call('GET', `${root}/json`, { headers: { 'x-api-key': made.body.data.rawKey } }));
        record('revoked', await call('DELETE', `${root}/keys/${made.body.data.keyId}`, { as: alice }));
        record('after revoke', await call('GET', `${root}/json`, { headers: { 'x-api-key': made.body.data.rawKey } }));
        await http('DELETE', `${root}/keys/none`, { as: alice });
        await http('GET', `${root}/keys`, { as: alice });
        await http('POST', `/api/export/custom-export/${ID.cfgLegacy}/keys`, { as: stranger, body: { name: 'On a legacy document' } });
        await http('POST', `${root}/access`, { as: alice, body: { email: ' Bob@Example.com ' } });
        await http('POST', `${root}/access`, { as: alice, body: { email: 'bob@example.com' } });
        await http('POST', `${root}/access`, { as: alice, body: {} });
        await http('POST', `${root}/access`, { as: bob, body: { email: 'x@example.com' } });
        await http('GET', root, { as: bob });
        await sleep(50);
        await http('GET', `${root}/access`, { as: alice });
        await http('DELETE', `${root}/access/bob%40example.com`, { as: alice });
        await http('DELETE', `${root}/access/nobody%40example.com`, { as: alice });
        await http('GET', root, { as: bob });
        await http('POST', `/api/export/custom-export/${ID.cfgLegacy}/access`, { as: stranger, body: { email: 'x@example.com' } });
        await http('DELETE', `/api/export/custom-export/${ID.cfgAll}/access/x%40example.com`, { as: stranger });
    },

    async 'login rollup'({ record }) {
        const activity = require('../../src/services/activity.service');
        await activity.touchLastActive(ALICE.sub, 'alice.new@example.com');
        await activity.touchLastActive(ALICE.sub, null);
        await activity.touchLastActive('auth0|only-login', 'only@example.com');
        await activity.touchLastActive('auth0|brand-new');
        await activity.touchLastActive(null, 'x@example.com');
        await activity.recordActivity('product_view', { ownerSub: BOB.sub, resourceId: 12, metadata: { a: undefined, b: null } });
        await activity.recordActivity('product_view');
        record('done', true);
        await require('../../src/services/ai/analytics.service').logAiUsage('op', { promptTokenCount: 1, candidatesTokenCount: undefined, totalTokenCount: 3 }, 'model');
    },

    async 'partner notes'({ http, call, record }) {
        const root = `/api/admin/partners/${encodeURIComponent(ALICE.sub)}/notes`;
        const made = record('added', await call('POST', root, { as: admin, body: { text: ' hello ', authorName: 'Admin A', authorEmail: 'admin@example.com' } }));
        await http('POST', root, { as: admin, body: { text: 5 } });
        await http('POST', root, { as: admin, body: { text: ' ' } });
        record('other partner', await call('DELETE', `/api/admin/partners/none/notes/${made.body.note._id}`, { as: admin }));
        record('deleted', await call('DELETE', `${root}/${made.body.note._id}`, { as: admin }));
        record('again', await call('DELETE', `${root}/${made.body.note._id}`, { as: admin }));
        await http('DELETE', `${root}/nope`, { as: admin });
        await http('GET', root, { as: admin });
    },

    async 'own source life cycle'({ http, call, record }) {
        const root = '/api/export/external/sources';
        const body = { brand: ' Ünifiber Sails ', url: 'https://feeds.example.test/new.json ', authHeaderName: 'X-T', authToken: 'secret', schedule: { enabled: true, frequency: 'daily', timeOfDay: '04:30', everyHours: 0.5 }, options: { removalPolicy: 'keep', maxStalenessHours: 12.7, allowEmptyFeed: true, defaultStatus: 'nope' }, aiCategorization: { enabled: true, exportIds: [ID.setA, ' ', ID.setA] } };
        const made = record('created', await call('POST', root, { as: alice, body }));
        const url = `${root}/${made.body.source.feedId}`;
        await http('POST', root, { as: alice, body: { brand: 'x', url: 'ftp://x' } });
        for (const patch of [{ brand: 'Renamed', status: 'paused' }, { feed: { url: 'https://feeds.example.test/2.json', authHeaderName: '' } }, { feed: { authToken: '' } }, { schedule: { enabled: false } }, { schedule: { enabled: true, frequency: 'weekly', weekday: 3 } }, { options: { removalPolicy: 'zero_stock' }, aiCategorization: { exportIds: [] } }, { status: 'zz', brand: ' ' }]) {
            record('patched', await call('PUT', url, { as: alice, body: patch }));
        }
        await http('PUT', `${root}/feed_old`, { as: alice, body: { aiCategorization: { enabled: true }, schedule: { frequency: 'daily' }, options: { allowEmptyFeed: true } } });
        await http('PUT', `${root}/feed_other`, { as: alice, body: { brand: 'x' } });
        record('raw', await require('../../src/services/external/ownSource.service').getRawByFeedId(made.body.source.feedId));
        record('removed', await call('DELETE', url, { as: alice }));
        await http('DELETE', `${root}/feed_p7`, { as: alice });
        await http('DELETE', `${root}/feed_other`, { as: alice });
        await http('GET', root, { as: alice });
    },

    async 'feed test and imports, every outcome'({ http, record, settled }) {
        const importer = require('../../src/services/external/externalImport.service');
        const own = require('../../src/services/external/ownSource.service');
        const root = '/api/export/external';
        const url = 'https://feeds.example.test/old.json';
        await own.updateSource('feed_old', { status: 'active' });
        world.feeds[url] = feedJson([feedProduct('O1'), feedProduct('O2', { status: 'draft', variants: [{ sku: 'O2-1', stock: 1, price: { amount: 10, vat: 0, taxMode: 'net' } }] }), feedProduct('O3')]);
        await http('POST', `${root}/test`, { as: alice, body: { url } });
        await http('POST', `${root}/sources/feed_old/test`, { as: alice });
        record('first import', await importer.runImport('feed_old', { trigger: 'manual' }));
        world.feeds[url] = feedJson([feedProduct('O1', { name: 'Renamed' }), feedProduct('O4')]);
        record('second import, delist', await importer.runImport('feed_old', {}));
        await own.updateSource('feed_old', { options: { removalPolicy: 'zero_stock' } });
        world.feeds[url] = feedJson([feedProduct('O4')]);
        record('third import, zero stock', await importer.runImport('feed_old', {}));
        await own.updateSource('feed_old', { options: { removalPolicy: 'keep' } });
        record('fourth import, keep', await importer.runImport('feed_old', {}));
        world.feeds[url] = feedJson([]);
        record('empty feed', await importer.runImport('feed_old', {}));
        world.feeds[url] = '{broken';
        record('invalid', await importer.runImport('feed_old', {}));
        world.feeds[url] = 503;
        record('http error', await importer.runImport('feed_old', {}));
        await own.updateSource('feed_old', { status: 'paused' });
        record('paused', await importer.runImport('feed_old', {}));
        record('unknown', await importer.runImport('nope', {}));
        record('stored', await require('../../src/services/external/externalProducts.service').readPublished('feed_old'));
        await http('GET', `${root}/sources/feed_old/activity`, { as: alice });
        await http('POST', '/api/export/webhooks/sync/external', { key: FULL, body: {} });
        await http('POST', '/api/export/webhooks/sync/external', { key: FULL, body: { feedId: 'nope' } });
        await http('POST', '/api/export/webhooks/sync/external', { body: { feedId: 'nope' } });
        await http('POST', `${root}/sources/feed_old/import`, { as: alice });
        await settled(); // a second import of the same feed is refused while the first one runs
        await http('POST', '/api/admin/system/sync/own-sources/feed_old/run', { as: admin });
        await settled();
    },

    async 'own source scheduler claims due feeds in order'({ record, settled }) {
        const own = require('../../src/services/external/ownSource.service');
        const scheduler = require('../../src/services/external/externalScheduler.service');
        record('nothing due', await own.claimDueSource(Date.now(), 'me', 60000));
        const future = Date.parse('2039-06-02T00:00:00.000Z');
        record('earliest first', (await own.claimDueSource(future, 'me', 60000))?.feedId);
        record('locked', await own.claimDueSource(future, 'me', 60000));
        record('lock expired', (await own.claimDueSource(future + 60000, 'you', 60000))?.feedId);
        record('both due', (await own.claimDueSource(Date.parse('2040-06-02T00:00:00.000Z'), 'me', 60000))?.feedId);
        record('claimed document', await own.getRawByFeedId('feed_p7'));
        await own.recordHealth('feed_p7', { result: 'ok', counts: { products: 1 } });
        await own.recordHealth('feed_other', { result: 'fetch_error', error: { code: 'X' }, touchFetch: false });
        await own.recordHealth('nope', { result: 'ok' });
        await scheduler.tick();
        await settled();
    },

    async 'PNV import'({ http, record, call, settled }) {
        const header = 'Code;EAN koda;Product name;Žeton;Kratek opis;Podroben opis;Kategorije;Prikazna slika;Dodatna fotografija 1;Objavljeno;Arhivirano;Košarica;Mission;New;Priporočamo;Size;Koda nadprodukta;Dodatna vsebina 2;Dodatna vsebina 1';
        world.csv = `\ufeff${[
            header,
            'QT;;Patrik QT-Wave;patrik-qt-wave;s;"<p>a; ""b""</p>";Windsurf\\Boards;https://cdn.example.test/1.jpg;;1;0;1;0;1;0;;;two;one',
            'QT-71;383;Patrik QT-Wave 71;qt-71;;;;https://cdn.example.test/2.jpg;https://cdn.example.test/3.jpg;1;0;1;0;0;0;;QT;;',
            'NEW1;;Brand new;new1;;;;;;1;0;1;0;0;0;L;;;',
            'NEW1;;Same code twice;new1;;;;;;0;0;1;0;0;0;M;;;',
            'DUP;;Duplicate in the database;dup;;;;;;1;0;1;0;0;0;;;;',
            '12345;;Text code from the file;t;;;;;;1;0;1;0;0;0;;;;',
            'OFF;;Back again;off;;;;;;1;0;1;0;0;0;;;;'
        ].join('\n')}\n`;
        world.stock = [{ code: 'QT-71', amount: '5', reserved: '2', count_code: 'QT-71', mk_id: '1' }, { code: 'QT-71', amount: '1' }, { code: 'NEW1', amount: '3.5' }];
        world.pricelists = { 'QT-71': [{ title: 'RRP 2026', valid_from: '2026-01-01+01:00', price_def: { price: '1234,56', tax_desc: '22 %' } }, { title: 'Other', valid_from: '2026-01-01+01:00' }], NEW1: [{ title: 'RRP 2025', valid_from: '2025-01-01+01:00', price_def: { price: 'on request', tax_desc: 'none' } }] };
        const scheduler = require('../../src/services/pnv/pnvScheduler.service');
        record('stats', await require('../../src/services/pnv/pnvProductsSync.service').runPnvProductSync());
        record('again', await require('../../src/services/pnv/pnvProductsSync.service').runPnvProductSync());
        record('new product', await call('GET', '/api/product/NEW1', { key: FULL }));
        await http('GET', '/api/export/shopify/pricelists', { as: alice });
        world.ai = pickFirst;
        const jobs = async () => (await backend.dump('shopify_sync_jobs')).length;
        const jobsBefore = await jobs();
        await http('POST', '/api/export/webhooks/sync/pnv', { key: FULL, body: { webhook: 'https://callback.example.test/pnv' } });
        // The callback goes out before the pushes to the stores are queued.
        await settled(async () => fakes.outbound.some((o) => o.to === 'callback') && await jobs() === jobsBefore + 3);
        world.csv = header;
        record('empty file', await require('../../src/services/pnv/pnvProductsSync.service').runPnvProductSync());
        record('status', await scheduler.getStatus());
    },

    async 'PNV scheduler slots'({ http, record, settled }) {
        const scheduler = require('../../src/services/pnv/pnvScheduler.service');
        world.csv = 'Code;Product name;Objavljeno;Koda nadprodukta\nA1;A one;1;\n';
        world.ai = pickFirst;
        process.env.PRODUCTS_DOWNLOAD_SCHEDULE = '0 * * * *';
        try {
            await scheduler.tick();
            const runs = record('not due', (await scheduler.getStatus()).runs.length);
            await http('POST', '/api/admin/system/sync/pnv/run', { as: admin });
            await http('POST', '/api/admin/system/sync/pnv/run', { as: admin });
            await settled(async () => (await scheduler.getStatus()).runs.length > runs);
            record('after a manual run', await scheduler.getStatus());
            process.env.PRODUCTS_DOWNLOAD_SCHEDULE = '30 2 * * *';
            await scheduler.start();
            await settled();
            record('new schedule', await scheduler.getStatus());
            scheduler.stop();
        } finally { process.env.PRODUCTS_DOWNLOAD_SCHEDULE = 'off'; }
    },

    async 'AI categorisation'({ http, record, settled }) {
        const ai = require('../../src/services/ai/categoryIdentification.service');
        const root = '/api/export/webhooks';
        world.ai = pickFirst;
        record('catalogue', await ai.identifyProductCategories(ID.setA));
        record('second time', await ai.identifyProductCategories(ID.setA));
        record('no categories', await ai.identifyProductCategories(ID.setOff));
        for (const [feed, set] of [['feed_p7', ID.setA], ['feed_p7', ID.setA], ['feed_p7', ID.setB], ['feed_other', ID.setA], ['feed_p7', 'none']]) record(`${feed} ${set}`, await ai.ensureFeedCategorized(feed, set));
        world.ai = () => { throw new Error('model down'); };
        record('model down', await ai.identifyProductCategories(ID.setB));
        record('feed, model down', await ai.ensureFeedCategorized('feed_other', ID.setB));
        await http('GET', `/api/export/exports/${ID.setA}/ai-status`, { as: alice });
        await http('GET', `/api/export/exports/${ID.setB}/ai-status`, { as: alice });
        world.ai = pickFirst;
        await http('POST', `${root}/categorize`, { key: FULL, body: { exportId: ID.setA, products: [{ code: 'x', name: 'X' }] } });
        await http('POST', `${root}/categorize`, { key: FULL, body: { exportId: 'none', products: [{ code: 'x', name: 'X' }] } });
        await http('POST', `${root}/sync/ai-categorization`, { key: FULL, body: { webhook: 'https://callback.example.test/ai' } });
        await settled(() => fakes.outbound.some((o) => o.to === 'callback'));
        record('interrupted', await ai.failInterruptedCategorizationRuns());
    },

    async 'startup: interrupted runs and owner backfill'({ record }) {
        const jobs = require('../../src/services/shopify/shopifySyncJobs.service');
        const ai = require('../../src/services/ai/categoryIdentification.service');
        record('runs', [await jobs.failInterruptedRuns(), await ai.failInterruptedCategorizationRuns(), await jobs.failInterruptedRuns()]);
        await require('../../src/repositories').exportConfigs.backfillOwners();
    },

    async 'connecting a store'({ http, call, record }) {
        const root = '/api/export/shopify';
        const signed = (query, secret = 'shared-client-secret') => new URLSearchParams({ ...query, hmac: hmacOf(query, secret) });
        const start = async (shop, as) => new URL((await call('GET', `${root}/connect?shop=${shop}`, { as })).body.url).searchParams.get('state');
        await http('GET', `${root}/connect?shop=not%20valid`, { as: alice });
        for (const [shop, as] of [['brand-new', alice], ['alice-one', alice], ['alice-one', bob], ['gone', alice]]) {
            const query = { shop: `${shop}.myshopify.com`, code: 'c', state: await start(shop, as), timestamp: '1' };
            const installed = record(`installed ${shop}`, await call('GET', `${root}/callback?${signed(query)}`));
            // A store that is new to the account waits until that account claims it.
            const claimToken = new URL(installed.location).searchParams.get('claim');
            if (claimToken) for (const who of [bob, alice]) record(`claim ${shop}`, await call('POST', `${root}/connection/claim`, { as: who, body: { shop: query.shop, claimToken } }));
        }
        await http('GET', `${root}/callback?shop=x.myshopify.com&code=c&state=x&hmac=bad`);
        await http('GET', `${root}/entry?${signed({ shop: SHOP_A })}`);
        await http('GET', `${root}/entry?${signed({ shop: 'unknown.myshopify.com' })}`);
        // Installed from Shopify first: pending until somebody signs in and claims it.
        const pending = async (shop) => {
            const entry = await call('GET', `${root}/entry?${signed({ shop })}`);
            void entry;
            const { signState } = require('../../src/services/shopify/crypto.service');
            const answer = await call('GET', `${root}/callback?${signed({ shop, code: 'c', state: signState({ shop }) })}`);
            const claim = new URL(answer.location).searchParams.get('claim');
            return claim;
        };
        const claim = await pending('claimed.myshopify.com');
        await http('POST', `${root}/connection/claim`, { as: alice, body: { shop: 'claimed.myshopify.com', claimToken: 'wrong' } });
        await http('POST', `${root}/connection/claim`, { as: alice, body: { shop: 'claimed.myshopify.com', claimToken: claim } });
        await http('POST', `${root}/connection/claim`, { as: alice, body: { shop: 'claimed.myshopify.com', claimToken: claim } });
        const again = await pending(SHOP_B);
        await pending(SHOP_B);
        await http('POST', `${root}/connection/claim`, { as: alice, body: { shop: SHOP_B, claimToken: again } });
        const last = await pending(SHOP_B);
        await http('POST', `${root}/connection/claim`, { as: alice, body: { shop: SHOP_B, claimToken: last } });
        const declined = await pending('declined.myshopify.com');
        await http('POST', `${root}/connection/decline`, { body: { shop: 'declined.myshopify.com', claimToken: declined }, as: bob });
        await http('POST', `${root}/connection/decline`, { body: { shop: 'declined.myshopify.com', claimToken: declined }, as: bob });
        await http('POST', `${root}/connection/claim`, { as: alice, body: {} });
        await http('GET', `${root}/connections`, { as: alice });
    },

    async 'connecting a store with the partner own app'({ http, call, record }) {
        const root = '/api/export/shopify';
        const signed = (query, secret) => new URLSearchParams({ ...query, hmac: hmacOf(query, secret) });
        const shop = 'own-app.myshopify.com';
        await http('POST', `${root}/connect-custom`, { as: alice, body: { shop: 'fake', accessToken: 'shpat_x' } });
        await http('POST', `${root}/connect-custom`, { as: alice, body: { shop: 'other', accessToken: 'shpat_x' } });
        await http('POST', `${root}/connect-custom`, { as: alice, body: { shop: 'fake' } });
        const begun = await call('POST', `${root}/connect-custom-oauth`, { as: alice, body: { shop, clientId: 'cid', clientSecret: 'csecret' } });
        const state = new URL(begun.body.url).searchParams.get('state');
        record('bad signature', await call('GET', `${root}/callback-custom?${signed({ shop, code: 'c', state }, 'wrong')}`));
        const installed = record('installed', await call('GET', `${root}/callback-custom?${signed({ shop, code: 'c', state }, 'csecret')}`));
        const claimToken = new URL(installed.location).searchParams.get('claim');
        for (const who of [bob, alice]) record('claim', await call('POST', `${root}/connection/claim`, { as: who, body: { shop, claimToken } }));
        record('state used twice', await call('GET', `${root}/callback-custom?${signed({ shop, code: 'c', state }, 'csecret')}`));
        await http('GET', `${root}/callback-custom?shop=${shop}&code=c`);
        const id = (await call('GET', `${root}/connections`, { as: alice })).body.connections.find((c) => c.shopDomain === shop)._id;
        record('reconnect', { status: (await call('GET', `${root}/connection/${id}/reconnect-custom`, { as: alice })).status });
        await http('GET', `${root}/connection/${ID.connA}/reconnect-custom`, { as: alice });
    },

    async 'store settings, keys, disconnect and webhooks'({ http, call, record }) {
        const root = `/api/export/shopify/connection/${ID.connA}`;

        const scopes = [
            { type: 'own_source', feedId: 'feed_p7', locationId: 'gid://shopify/Location/2', priceFactor: '1,5', titlePrefix: ' P7 ', compareAtPricelist: '' },
            { type: 'export_config', exportConfigId: ID.cfgSimple, locationId: 'gid://shopify/Location/1', name: ' Named ', enabled: false },
            null
        ];
        await http('PUT', `${root}/config`, { as: alice, body: { config: { syncPrices: true, priceFactor: 0, priceRounding: { enabled: true, step: 10, offset: 9 }, titlePrefix: ' x ', unknown: 1, variantOptionName: 'Size' }, displayName: '  My shop ', shopifyLocationId: 'gid://shopify/Location/2' } });
        await http('PUT', `${root}/config`, { as: alice, body: { config: { scopes } } });
        await http('PUT', `${root}/config`, { as: alice, body: { config: { scope: { type: 'own_source', feedId: 'feed_p7' }, scopes: null }, displayName: '' } });
        await http('PUT', `${root}/config`, { as: alice, body: {} });
        await http('PUT', `/api/export/shopify/connection/${ID.connC}/config`, { as: alice, body: {} });
        const made = record('key', await call('POST', `${root}/keys`, { as: alice, body: { name: 'Hub' } }));
        const key = { as: `Bearer ${made.body.key.rawKey}`, headers: { 'x-shop-domain': SHOP_A } };
        record('key works', await call('GET', '/api/v1/connection', key));
        await sleep(50);
        await http('GET', `${root}/keys`, { as: alice });
        record('revoke', await call('DELETE', `${root}/keys/${made.body.key.keyId}`, { as: alice }));
        record('key is dead', await call('GET', '/api/v1/connection', key));
        await http('DELETE', `${root}/keys/none`, { as: alice });
        await http('POST', `${root}/recreate`, { as: alice, body: { parentCodes: ['P7-A', 'QT'] } });
        await http('POST', `${root}/recreate`, { as: alice, body: { parentCodes: ['P7-A'], cancel: true } });
        await http('POST', `${root}/recreate`, { as: alice, body: { parentCodes: [] } });
        const webhook = (topic, shop, secret = 'shared-client-secret') => {
            const body = JSON.stringify({ shop });
            return http('POST', '/api/export/shopify/webhooks', { body, headers: { 'content-type': 'application/json', 'x-shopify-topic': topic, 'x-shopify-shop-domain': shop, 'x-shopify-hmac-sha256': crypto.createHmac('sha256', secret).update(body).digest('base64') } });
        };
        await webhook('app/uninstalled', SHOP_A, 'bad');
        await webhook('app/uninstalled', 'bob-store.myshopify.com', 'bob-secret');
        await webhook('customers/redact', SHOP_A);
        await webhook('app/uninstalled', SHOP_A);
        await http('DELETE', `/api/export/shopify/connection/${ID.connB}`, { as: alice });
        await http('DELETE', `/api/export/shopify/connection/${ID.connB}`, { as: alice });
        await webhook('shop/redact', SHOP_A);
        await http('GET', '/api/export/shopify/connections', { as: alice });
    },

    async 'disconnect uninstalls the app; abandoned installs are swept'({ http, record }) {
        await http('DELETE', `/api/export/shopify/connection/${ID.connA}`, { as: alice });
        const cleanup = require('../../src/services/shopify/pendingCleanup.service');
        record('sweep', await cleanup.runSweep());
        record('sweep again', await cleanup.runSweep());
    },

    async 'feed removed from the stores that use it'({ record }) {
        const connections = require('../../src/services/shopify/shopifyConnection.service');
        record('unlinked', await connections.unlinkFeedFromConnections('feed_p7'));
        record('again', await connections.unlinkFeedFromConnections('feed_p7'));
        await connections.setStatus(ID.connA, 'error', { note: 1 });
        await connections.setStatus('nope', 'error');
        await connections.updateLastSync(ID.connA, { lastSyncStatus: 'done' });
        await connections.updateLastSync(ID.connB);
    },

    async 'product map and runs'({ record }) {
        const map = require('../../src/services/shopify/shopifyProductMap.service');
        const jobs = require('../../src/services/shopify/shopifySyncJobs.service');
        const match = (sku, extra = {}) => ({ parentCode: 'P', variantCode: sku, sku, barcode: '', shopifyProductId: 'p', shopifyVariantId: 'v', shopifyInventoryItemId: undefined, ...extra });
        record('upsert', await map.bulkUpsertMatches(ID.connA, SHOP_A, [match('QT-71'), match('n1', { barcode: '1' }), match('n1', { barcode: '2' }), match('n2')]));
        record('none', await map.bulkUpsertMatches(ID.connA, SHOP_A, []));
        await map.bulkSetState(ID.connA, [{ sku: 'QT-71', state: 'synced', hash: 'h', stockLocationId: 'l' }, { sku: 'n1', state: 'error', error: 'e' }, { sku: 'n1', state: 'synced', pushedAt: new Date(0) }, { sku: 'none', state: 'synced' }]);
        await map.bulkSetHashes(ID.connA, [{ sku: 'n2', priceHash: 'a', lastCompareAt: null, imageMedia: [{ url: 'u', mediaId: 'm' }] }, { sku: 'n2', contentHash: 'c' }, { sku: 'QT-77' }, { sku: 'none', priceHash: 'x' }]);
        record('counts', await map.getStateCounts(ID.connA));
        record('marked', [await map.markDeletedInStore(ID.connA, ['n1', 'n2', 'none']), await map.markDeletedInStore(ID.connA, [])]);
        record('recreate', [await map.requestRecreate(ID.connA, ['P', 'QT'], true), await map.requestRecreate(ID.connA, ['none'], true)]);
        record('deleted', await map.getDeletedInStore(ID.connA));
        record('removed', [await map.deleteBySkus(ID.connA, ['n1', 'none']), await map.deleteBySkus(ID.connA, [])]);
        record('map', await map.getMapBySku(ID.connA));
        await map.deleteForConnection(ID.connB);
        const run = await jobs.startRun(ID.connA, SHOP_A, { trigger: 't', scopeIds: 'not a list' });
        record('run', run);
        await jobs.finishRun(run._id, { status: 'done', counts: { pushed: 2 } });
        await jobs.failStaleRuns(ID.connB);
        record('latest', await jobs.getLatestRun(ID.connA));
        record('no runs', await jobs.getLatestRun(ID.connC));
        await jobs.deleteForConnection(ID.connB);
    }
});
