/** What keeps one request or one statement from holding up the service, and what a push does when a statement is ended. */
require('../support/env');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.TEST_BACKEND = '';
process.env.DATABASE_STATEMENT_TIMEOUT_MS = '700';
const mongoUrl = process.env.TEST_MONGO_URL;
const backend = require('../support/backend');
const fakes = require('../support/fakes');
fakes.install();
const { normalise } = require('../support/normalise');
const { settled } = require('../support/scenario');
const { seeds, product, ID, SHOP_A } = require('../support/fixtures');
const db = require('../../src/db');
const { sql } = db;
const repositories = require('../../src/repositories');

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const ENDED = { code: '57014' };

let server;
let base;
before(async () => {
    await backend.start();
    server = require('../../src/app').app.listen(0, '127.0.0.1');
    await new Promise((r) => { server.once('listening', r); });
    base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
    server.close();
    server.closeAllConnections();
    await backend.stop();
});
beforeEach(() => backend.clear());

const get = async (url) => {
    const res = await fetch(base + url);
    return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
};
const search = (q) => get(`/api/product/search?q=${encodeURIComponent(q)}`);
const many = (n, letter = 'w') => Array.from({ length: n }, (_, i) => `${letter}${i.toString(36)}`).join(' ');
const catalogue = (n) => Array.from({ length: n }, (_, i) => ({
    code: `CODE${i}`, product_name: `Product number ${i}`, active: true, published: true,
    child_products: Array.from({ length: 5 }, (_, k) => ({ code: `CODE${i}-${k}`, ean_code: `38${i}${k}`, product_name: `Variant ${k} of ${i}`, published: true }))
}));

/** Counts the calls of one repository method while `run` works. */
async function callsOf(repository, method, run) {
    const original = repository[method];
    let calls = 0;
    repository[method] = (...args) => { calls += 1; return original(...args); };
    try { await run(); } finally { repository[method] = original; }
    return calls;
}

test('a search text has a limit of 200 characters and 10 different words', async () => {
    await repositories.products.upsertByCode(catalogue(3));
    const refused = ['x'.repeat(201), many(11), many(1000)];
    const reads = await callsOf(repositories.products, 'search', async () => {
        for (const q of refused) {
            const answer = await search(q);
            assert.equal(answer.status, 400);
            assert.deepEqual(JSON.parse(answer.text), { success: false, message: 'Query param q can have at most 200 characters and 10 different words.' });
        }
    });
    assert.equal(reads, 0, 'refused before the database is asked');
    for (const q of ['x'.repeat(200), many(10), `  ${'x'.repeat(200)}  `, 'Product number 1 '.repeat(11)]) assert.equal((await search(q)).status, 200, q);
    assert.equal(JSON.parse((await search('Product number 1 '.repeat(11))).text).data.length, 5, 'a repeated word counts once');
});

test('a product is left at the first missing word', async () => {
    await repositories.products.upsertByCode(catalogue(300));
    const words = many(3000).split(' ');
    const started = performance.now();
    assert.deepEqual(await repositories.products.search('nothing', words, { publishedOnly: true }), []);
    assert.ok(performance.now() - started < 600, `${Math.round(performance.now() - started)} ms`);
});

test('a search finds what it found before', { skip: mongoUrl ? false : 'needs TEST_MONGO_URL' }, async () => {
    process.env.MONGO_URI = mongoUrl;
    process.env.MONGO_DB_NAME = backend.name;
    const old = require('../../scripts/mongo-migration/mongo-repositories');
    await old.database.connect();
    try {
        await old.database.prepare();
        let state = 7;
        const random = (n) => { state = (state * 48271) % 2147483647; return state % n; };
        const parts = ['Patrik', 'QT-Wave', 'wave', 'WAVE', 'Čoln', 'čoln', 'Ärmel', 'foil', '71', '7', '5.3', '(85)', '[V2]', '100%', 'a_b', 'a\\b', '+', 'jadro', 'Point-7', '🏄'];
        const text = (max) => Array.from({ length: 1 + random(max) }, () => parts[random(parts.length)]).join([' ', '  ', '-'][random(3)]);
        const name = () => [undefined, null, '', 12][random(24)] ?? text(5);
        const docs = Array.from({ length: 250 }, (_, i) => ({
            code: `${parts[random(parts.length)]}-${i}`, ean_code: [null, '', `38${i}`][random(3)], product_name: name(),
            published: random(5) > 0, active: random(6) > 0,
            ...(random(4) ? { child_products: Array.from({ length: random(4) }, (_, k) => ({ code: `v${i}-${k}`, ean_code: `39${i}${k}`, product_name: name(), published: random(4) > 0 })) } : {})
        }));
        await backend.seed('products', structuredClone(docs));
        await old.database.collection('products').insertMany(structuredClone(docs));
        let found = 0;
        for (let i = 0; i < 400; i++) {
            const picked = String(docs[random(docs.length)].product_name ?? 'x');
            const query = [() => text(3), () => picked, () => picked.slice(0, 2 + random(6)), () => `${text(1)} ${picked.slice(-3)}`, () => String(random(300))][random(5)]().trim() || 'x';
            const words = query.split(/\s+/);
            const options = { publishedOnly: random(2) === 0 };
            const codes = (rows) => rows.map((r) => r.code).sort();
            const [want, got] = [codes(await old.products.search(query, words, options)), codes(await repositories.products.search(query, words, options))];
            assert.deepEqual(got, want, JSON.stringify({ query, options }));
            if (want.length) found += 1;
        }
        assert.ok(found > 150, `${found} searches found something`);
    } finally {
        await old.database.collection('products').db.dropDatabase();
        await old.database.close();
    }
});

for (const [url, method] of [['/api/product', 'listPublished'], ['/api/export/recharge/xml/all', 'listAll']]) {
    test(`requests for ${url} at the same moment read the catalogue once`, async () => {
        await repositories.products.upsertByCode(catalogue(200));
        const answers = [];
        const reads = await callsOf(repositories.products, method, async () => { answers.push(...await Promise.all(Array.from({ length: 12 }, () => get(url)))); });
        assert.ok(reads >= 1 && reads < 12, `${reads} reads`);
        assert.equal(new Set(answers.map((a) => `${a.status} ${a.type} ${a.text}`)).size, 1);
        assert.equal(answers[0].status, 200);
        await repositories.products.upsertByCode([{ code: 'LATER', product_name: 'Later', active: true, published: true, child_products: [] }]);
        assert.match((await get(url)).text, /LATER/, 'nothing is kept for the next request');
    });
}

test('a list of exports has at most 1000 rows, however many are asked for', async () => {
    const { getAllExportConfigs } = require('../../src/services/customExport.service');
    const asked = [];
    const original = repositories.exportConfigs.list;
    repositories.exportConfigs.list = (options) => { asked.push(options.limit); return original(options); };
    try {
        for (const limit of [undefined, '20', '1000', '1001', '99999999999999999999', '-5']) assert.deepEqual(await getAllExportConfigs({ limit }, { sub: 'a', email: 'a@example.com' }), []);
    } finally { repositories.exportConfigs.list = original; }
    assert.deepEqual(asked, [50, 20, 1000, 1000, 1000, 5]);
});

test('a statement that takes too long is ended and gives its connection back', async () => {
    await assert.rejects(Promise.all(Array.from({ length: db.POOL_SIZE }, () => sql`SELECT pg_sleep(5)`)), ENDED);
    await Promise.all(Array.from({ length: db.POOL_SIZE * 2 }, () => sql`SELECT 1`));
    await sql.begin(async (tx) => { await db.withoutTimeLimit(tx); await tx`SELECT pg_sleep(1)`; });
    await assert.rejects(sql`SELECT pg_sleep(5)`, ENDED, 'the limit is back after the transaction');
});

/** Holds a lock as a very slow writer would, while `run` works. */
async function whileLocked(subject, run) {
    let release;
    const held = new Promise((r) => { release = r; });
    let locked;
    const ready = new Promise((r) => { locked = r; });
    const holder = sql.begin(async (tx) => { await db.withoutTimeLimit(tx); await db.lock(tx, subject); locked(); await held; });
    await ready;
    const work = run();
    work.catch(() => {});
    await wait(1200);
    release();
    await holder;
    return work;
}

test('the record of a push has no time limit; an import that is ended changes nothing it did not finish', async () => {
    const store = '6b0000000000000000000001';
    await whileLocked(`shopify_product_map:${store}`, () => repositories.productMap.upsertMany(store, [{ sku: 'A', parentCode: 'P' }]));
    await whileLocked(`shopify_product_map:${store}`, () => repositories.productMap.updateMany(store, [{ sku: 'A', fields: { state: 'synced' } }]));
    await whileLocked(`shopify_product_map:${store}`, () => repositories.productMap.updateBySkus(store, ['A'], { state: 'done' }));
    assert.equal((await repositories.productMap.list(store))[0].state, 'done');
    await assert.rejects(whileLocked('products', () => repositories.products.upsertByCode(catalogue(1))), ENDED);
    assert.deepEqual(await repositories.products.listAll(), []);
});

test('a feed import that is ended does not zero or delist anything', async () => {
    const importer = require('../../src/services/external/externalImport.service');
    for (const c of backend.COLLECTIONS) await backend.seed(c, structuredClone(seeds[c]));
    fakes.reset();
    await require('../../src/services/external/ownSource.service').updateSource('feed_p7', { status: 'active', options: { removalPolicy: 'zero_stock' } });
    const [source] = (await repositories.ownSources.listAll()).filter((s) => s.feedId === 'feed_p7');
    fakes.world.feeds[source.feed.url] = {
        schemaVersion: '1.0', generatedAt: new Date().toISOString(), currency: 'EUR', brand: 'Point-7',
        products: [{ externalId: 'ONLY', name: 'Only one left', status: 'active', images: [{ src: 'https://cdn.example.test/a.jpg' }], variants: [{ sku: 'ONLY-1', stock: 3, price: { amount: 10, vat: 22, taxMode: 'gross' } }] }]
    };
    const stock = async () => (await repositories.externalProducts.listByFeed('feed_p7')).map((p) => [p.externalId, p.active, p.published, p.stock_amount, (p.child_products || []).map((v) => v.stock_amount)]);
    const earlier = await stock();
    fakes.outbound.length = 0;
    await assert.rejects(whileLocked('external_products', () => importer.runImport('feed_p7', {})), ENDED);
    assert.deepEqual(await stock(), earlier);
    assert.deepEqual(fakes.outbound, [], 'and nothing goes to a store');
    assert.equal((await importer.runImport('feed_p7', {})).ok, true, 'the same feed is imported once the database keeps up');
    assert.notDeepEqual(await stock(), earlier);
    await settled(); // that import pushes to its stores in the background
});

test('a push whose statement is ended sends a source completely or not at all, never a wrong stock', { timeout: 600_000 }, async (t) => {
    const sync = require('../../src/services/shopify/shopifySync.service');
    const queue = require('../../src/services/shopify/shopifyQueue.service');

    // Every call of a repository method is a place where the database can fail.
    let calls = [];
    let failAt = -1;
    const undo = [];
    for (const [name, repository] of Object.entries(repositories)) {
        if (name === 'database') continue;
        for (const [method, original] of Object.entries(repository)) {
            if (typeof original !== 'function') continue;
            repository[method] = async (...args) => {
                calls.push(`${name}.${method}`);
                if (calls.length - 1 === failAt) throw Object.assign(new Error('canceling statement due to statement timeout'), ENDED);
                return original(...args);
            };
            undo.push(() => { repository[method] = original; });
        }
    }
    t.after(() => { for (const u of undo) u(); });

    const reset = async () => {
        failAt = -1;
        await backend.clear();
        // Without the second products of a code that is taken: they share one listing here, and the last one written sets its stock.
        const twins = [product(12), product(15)];
        for (const c of backend.COLLECTIONS) await backend.seed(c, structuredClone(seeds[c].filter((d) => !twins.includes(d._id))));
        fakes.reset();
        const store = fakes.store(SHOP_A);
        store.addProduct('QT', { title: 'Old title', options: [{ name: 'Size', values: ['71', '77'] }], variants: [{ sku: 'QT-71', price: '1.00' }, { sku: 'QT-77', price: '2.00' }] });
        store.addProduct('P7-Z', { title: 'zeta', variants: [{ sku: 'P7-Z-1', price: '5.00' }] });
        store.addProduct('NOACT', { title: 'No active flag', variants: [{ sku: 'NOACT' }] });
        return store;
    };
    /** One run; answers the mutations it sent. */
    const push = async (scopeIds, fail = -1) => {
        fakes.outbound.length = 0;
        calls = [];
        failAt = fail;
        await sync.startStockSync(ID.connA, { trigger: 'manual', scopeIds }).catch((error) => { if (fail < 0) throw error; });
        do { await wait(5); } while (queue.isBusy(SHOP_A));
        failAt = -1;
        return fakes.outbound.filter((o) => o.to === 'shopify').map((o) => JSON.stringify(normalise(o))).sort();
    };
    const stockOf = (store) => Object.fromEntries(store.allVariants().flatMap((v) => [...(store.levels.get(v.inventoryItem.id) ?? [])].map(([place, n]) => [`${v.sku} @ ${place}`, n])));

    await require('../../src/services/shopify/sourcesApi.service').listSources(ID.connA).catch(() => {});
    let store = await reset();
    const everything = await push();
    const steps = [...calls];
    const rightStock = stockOf(store);
    await push();
    const finalStock = stockOf(store);
    const finalSkus = store.allVariants().map((v) => String(v.sku)).sort();
    assert.ok(everything.length > 5 && steps.length > 10 && Object.values(rightStock).some((n) => n > 0), JSON.stringify([everything.length, steps]));
    store = await reset();
    const onlyFeed = await push(['sc_feed']);
    const onlyExport = everything.filter((m) => !onlyFeed.includes(m));

    const outcomes = {};
    for (const [i, step] of steps.entries()) {
        store = await reset();
        const sent = await push(undefined, i);
        const where = `ended at step ${i} (${step})`;
        const stock = stockOf(store);
        for (const [item, n] of Object.entries(stock)) assert.equal(n, rightStock[item], `${where}: ${item}`);
        const kind = Object.entries({ nothing: [], everything, onlyFeed, onlyExport }).find(([, list]) => JSON.stringify(list) === JSON.stringify(sent))?.[0] ?? 'part';
        // The product map has no time limit (see the test above), so only a lost connection can end a push there.
        if (!step.startsWith('productMap.')) assert.notEqual(kind, 'part', `${where} sent ${sent.length} of ${everything.length}`);
        (outcomes[kind] ??= []).push(step);

        await push();
        await push();
        assert.deepEqual(stockOf(store), finalStock, `${where}: the next run puts everything right`);
        assert.deepEqual(store.allVariants().map((v) => String(v.sku)).sort(), finalSkus, `${where}: and creates nothing twice`);
    }
    t.diagnostic(JSON.stringify(outcomes));
});
