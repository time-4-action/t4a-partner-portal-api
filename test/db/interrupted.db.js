/**
 * The database goes away, or the service is killed, at every single step of the work that touches stores.
 * Afterwards the same work runs once more, and the store and the records must look as if nothing had
 * happened: nothing created twice, nothing the merchant deleted back, no store cut off.
 *
 * Every step gets the last two faults, and one of the others in turn. `INTERRUPT=all` gives every step all of them (15 minutes;
 * run it after a change to the sync or to src/db), `INTERRUPT=<fault>` gives every step that one.
 * `INTERRUPT_REAL_DB` names a container to stop and pause for real, for the time in `INTERRUPT_MS`.
 */
require('../support/env');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

process.env.TEST_BACKEND = '';
const backend = require('../support/backend');
const fakes = require('../support/fakes');
fakes.install();
const { startProxy } = require('../support/proxy');
const { normalise } = require('../support/normalise');
const { seeds, ID, ALICE, SHOP_A, SHOP_C, product, external, ext, extVariant } = require('../support/fixtures');
const { decryptToken } = require('../../src/services/shopify/crypto.service');

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
// The sync gives Shopify seconds to process pictures; the store in these tests is ready at once.
const { setTimeout: realTimeout } = global;
global.setTimeout = (run, ms, ...args) => realTimeout(run, ms === 1500 || ms === 2000 ? 1 : ms, ...args);

const container = process.env.INTERRUPT_REAL_DB;
const OUTAGE_MS = Number(process.env.INTERRUPT_MS) || 300;
const docker = (...args) => execFileSync('docker', [...args, container], { stdio: 'ignore' });

let proxy;
/** The loaded service. After `kill` its steps never go on, and `load` starts a new one, as Docker would. */
let service;
let steps;
let failAt = -1;
let fault;
/** Set by a fault that ends when the call it hit has given up. */
let recover;
/** Kills the service at the first step for which it is true; a finished step ends in `:done`. */
let dieAt = null;

async function step(name) {
    const mine = service;
    if (mine.dead) await new Promise(() => {});
    steps.push(name);
    if (steps.length - 1 === failAt || dieAt?.(name)) await fault();
    if (mine.dead) await new Promise(() => {});
}

function load() {
    for (const file of Object.keys(require.cache)) if (file.startsWith(fakes.SRC) && !file.endsWith('auth0.js')) delete require.cache[file];
    const loaded = (file) => require(path.join(fakes.SRC, file));
    const repositories = loaded('repositories');
    service = {
        dead: false, repositories, db: loaded('db'),
        sync: loaded('services/shopify/shopifySync.service'), jobs: loaded('services/shopify/shopifySyncJobs.service'),
        queue: loaded('services/shopify/shopifyQueue.service'), importer: loaded('services/external/externalImport.service'),
        connections: loaded('services/shopify/shopifyConnection.service'), pnv: loaded('services/pnv/pnvScheduler.service')
    };
    // An import starts its push in the background.
    const { syncConnectionsForFeed } = service.sync;
    service.sync.syncConnectionsForFeed = (...args) => (service.feedPush = syncConnectionsForFeed(...args));
    for (const [name, repository] of Object.entries(repositories)) {
        if (name === 'database') continue;
        for (const [method, original] of Object.entries(repository)) {
            if (typeof original !== 'function') continue;
            const mine = service;
            repository[method] = async (...args) => {
                await step(`${name}.${method}`);
                const result = await original(...args).catch(async (error) => {
                    const back = recover;
                    recover = null;
                    await back?.();
                    throw error;
                });
                if (dieAt?.(`${name}.${method}:done`) && !mine.dead) await FAULTS.killed();
                if (mine.dead) await new Promise(() => {});
                return result;
            };
        }
    }
}

const comeBack = async () => {
    if (!container) { proxy.resume(); await proxy.comeBack(); return; }
    execFileSync('docker', ['unpause', container], { stdio: 'ignore' });
};

/** Second products with a code that is taken: every run writes one over the other. */
const TWINS = new Set([product(12), product(15)]);

/** What can happen at a step. In the last three the call at that step fails, however long it waits. */
const FAULTS = {
    cut: async () => proxy.cut(),
    'lost commit': async () => proxy.loseNextCommit(),
    stopped: async () => { if (container) docker('stop', '-t', '1'); else proxy.goAway(); realTimeout(() => (container ? docker('start') : proxy.comeBack()), OUTAGE_MS); },
    paused: async () => { if (container) docker('pause'); else proxy.pause(); realTimeout(comeBack, OUTAGE_MS); },
    'stopped for long': async () => { process.env.DATABASE_WAIT_MS = '60'; proxy.goAway(); realTimeout(() => proxy.comeBack(), 400); },
    'given up on': async () => {
        process.env.DATABASE_WAIT_MS = '60';
        proxy.goAway();
        recover = async () => { process.env.DATABASE_WAIT_MS = '5000'; await proxy.comeBack(); };
    },
    killed: async () => { service.dead = true; service.killed(); }
};

async function reset() {
    failAt = -1;
    recover = null;
    dieAt = null;
    process.env.DATABASE_WAIT_MS = container ? '30000' : '5000';
    proxy.disarm();
    await comeBack().catch(() => {});
    if (service) service.dead = true;
    await service?.db.close();
    load();
    steps = [];
    await backend.clear();
    for (const c of backend.COLLECTIONS) await backend.seed(c, structuredClone(seeds[c].filter((d) => !TWINS.has(d._id))));
    fakes.reset();
    fakes.outbound.length = 0;
    Object.assign(fakes.world, {
        picturesLater: true,
        refuse: null,
        lose: null,
        refuseDeleted: true,
        ai: ({ messages }) => ({ results: codesIn(messages).map((code) => ({ code, catId: ID.catFoil })) }),
        before: async (method, url) => { if (/myshopify\.com/.test(url)) await step(`${method} ${url.replace(/^https:\/\/[^/]+\/admin\//, '')}`); }
    });
}
/** The product codes in a categorization request. */
const codesIn = (messages) => [...new Set([...JSON.stringify(messages).matchAll(/\\"code\\":\s*\\"([^"\\]+)\\"/g)].map((m) => m[1]))];

const idle = async (...shops) => { do { await wait(5); } while (shops.some((s) => service.queue.isBusy(s))); };
const push = async (id = ID.connA, shop = SHOP_A, scopeIds) => {
    await service.sync.startStockSync(id, { trigger: 'manual', scopeIds });
    await idle(shop);
};

/** Everything a merchant and a partner can see. */
async function look() {
    const stores = {};
    for (const shop of [SHOP_A, SHOP_C]) {
        const store = fakes.store(shop);
        stores[shop] = {
            // Publishing or linking a picture twice changes nothing in Shopify.
            products: [...store.products.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map((p) => ({
                ...p, publications: [...new Set(p.publications)], variants: p.variants.map((v) => ({ ...v, media: [...new Set(v.media.nodes.map((m) => m.id))] }))
            })),
            stock: Object.fromEntries([...store.levels].sort().map(([item, places]) => [item, Object.fromEntries([...places].sort())]))
        };
    }
    const created = fakes.outbound.filter((o) => ['ProductSet', 'VariantsBulkCreate'].includes(o.op)).flatMap((o) => (o.variables.input ?? o.variables).variants.map((v) => v.inventoryItem.sku)).sort();
    const pick = (doc, keys) => Object.fromEntries(keys.filter((k) => k in doc).map((k) => [k, doc[k]]));
    const [connections, map, jobs, external, unfinished] = await Promise.all([
        backend.dump('shopify_connections'), backend.dump('shopify_product_map'), backend.dump('shopify_sync_jobs'), backend.dump('external_products'),
        service.db.sql`SELECT doc FROM shopify_unfinished_products`
    ]);
    return normalise(JSON.parse(JSON.stringify({
        stores, created, uninstalled: fakes.outbound.filter((o) => o.to === 'shopify-uninstall'),
        connections: connections.map((c) => ({ ...pick(c, ['_id', 'ownerSub', 'shopDomain', 'status', 'lastSyncStatus']), token: c.accessTokenEnc && decryptToken(c.accessTokenEnc) })),
        map: map.map((m) => pick(m, ['connectionId', 'sku', 'state', 'error', 'shopifyProductId', 'lastCompareAt', 'stockLocationId', 'recreateRequested'])).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
        running: jobs.filter((j) => j.status === 'running' && j.connectionId !== ID.connB).length,
        lastRun: pick(jobs.findLast((j) => j.connectionId !== ID.connB), ['status', 'error']),
        external: external.map((e) => pick(e, ['feedId', 'externalId', 'active', 'published', 'stock_amount', 'child_products', 'ai_categories', 'product_name'])).sort((a, b) => (a.externalId + a.feedId < b.externalId + b.feedId ? -1 : 1)),
        unfinished: unfinished.length
    }), (key, value) => (key === 'at' ? undefined : value)));
}

/* ── The work ── */

const prices = (now, before) => [{ name: 'Point-7 Feed', valid_from: '2025-11-01T10:00:00.000Z', price: now, vat: 22 }, { name: 'Before', valid_from: '2025-11-01T10:00:00.000Z', price: before, vat: 22 }];
const image = (name) => `https://cdn.example.test/${name}.jpg`;

/** A settled store with a feed handed over to the merchant, who then deleted one of its listings, and news in the catalogue. */
async function storeWithNews() {
    const [conn] = seeds.shopify_connections;
    const scopes = structuredClone(conn.config.scopes);
    Object.assign(scopes[0], { id: 'sc_export' });
    Object.assign(scopes[1], {
        reviewNewProducts: false, syncImages: true, publicationIds: ['gid://shopify/Publication/10'], existingSalePolicy: 'leave',
        pricelistPriority: [{ name: 'Point-7 Feed', enabled: true, priority: 0 }], compareAtPricelist: 'Before', aiExportId: ID.setA
    });
    await backend.update('shopify_connections', ID.connA, { config: { ...conn.config, scopes } });
    await backend.update('own_sources', seeds.own_sources[0]._id, { aiCategorization: { enabled: true, exportIds: [ID.setA] } });
    await push();
    const store = fakes.store(SHOP_A);
    for (const [id, p] of store.products) if (p.variants.some((v) => v.sku === 'P7-M-1' || v.sku === 'p7-lower-1')) store.products.delete(id);
    await backend.seed('external_products', [1, 2, 3].map((n) => ext(20 + n, 'feed_p7', `NEW-${n}`, {
        images: [image(`new-${n}`)], tags: ['wave'], contentHash: `new-${n}`,
        child_products: [extVariant(`NEW-${n}-S`, { size: 'S', images: [image(`new-${n}-s`)], pricelist: prices(100, 150) }), extVariant(`NEW-${n}-L`, { size: 'L', pricelist: prices(110, 160) })]
    })));
    await stockIs(11, 'QT-71');
    fakes.outbound.length = 0;
}

async function stockIs(amount, code) {
    const parent = seeds.products.find((p) => (p.child_products || []).some((v) => v.code === code));
    await backend.update('products', parent._id, { child_products: parent.child_products.map((v) => (v.code === code ? { ...v, stock_amount: amount } : v)) });
}
/** Between the two runs the partner changes prices and stock. */
async function moreNews() {
    for (const n of [1, 2, 3]) {
        await backend.update('external_products', external(20 + n), {
            child_products: [extVariant(`NEW-${n}-S`, { size: 'S', stock_amount: 7, images: [image(`new-${n}-s`)], pricelist: prices(90, 140) }), extVariant(`NEW-${n}-L`, { size: 'L', pricelist: prices(95, 145) })]
        });
    }
    await stockIs(12, 'QT-71');
}

const feedOf = (names) => ({
    schemaVersion: '1.0', generatedAt: new Date().toISOString(), currency: 'EUR', brand: 'Point-7',
    products: names.map((name) => ({
        externalId: name, name, status: 'active', images: [{ src: image(name) }],
        variants: [{ sku: `${name}-1`, stock: 3, price: { amount: 10, vat: 22, taxMode: 'gross' } }]
    }))
});

const WORK = {
    'a sync of a store with new, changed and deleted listings': {
        prepare: storeWithNews, act: () => push(), between: moreNews, again: () => push()
    },
    'a stock sync': {
        async prepare() {
            await backend.update('shopify_connections', ID.connB, { status: 'uninstalled' });
            const [conn] = seeds.shopify_connections;
            await backend.update('shopify_connections', ID.connA, { config: { ...conn.config, scopes: [{ ...conn.config.scopes[0], id: 'sc_export', ownership: 'stock_only' }] } });
            fakes.store(SHOP_A).addProduct('QT', { title: 'Mine', variants: [{ sku: 'QT-71', price: '1.00' }, { sku: 'QT-77', price: '2.00' }] });
            await push();
            await stockIs(40, 'QT-71');
        },
        act: () => push(), between: () => stockIs(41, 'QT-77'), again: () => push()
    },
    'renewing a token': {
        connection: ID.connC,
        async prepare() {
            await backend.update('own_sources', seeds.own_sources[0]._id, { ownerSub: seeds.shopify_connections[2].ownerSub });
            fakes.world.renewals = { [SHOP_C]: `refresh-${SHOP_C}` };
        },
        act: () => push(ID.connC, SHOP_C), again: () => push(ID.connC, SHOP_C),
        // Killed between Shopify's answer and the database, no version of the service can know the new token.
        not: ['killed']
    },
    'claiming a store': {
        connection: null,
        prepare: async () => {},
        act: () => claim(), again: () => claim()
    },
    'importing a feed and pushing it': {
        async prepare() {
            const [source, conn] = [seeds.own_sources[0], seeds.shopify_connections[0]];
            await backend.update('shopify_connections', ID.connC, { status: 'uninstalled' });
            await backend.update('shopify_connections', ID.connA, { config: { ...conn.config, scopes: [{ ...conn.config.scopes[1], syncImages: true }] } });
            fakes.world.feeds[source.feed.url] = feedOf(['F1', 'F2', 'F3']);
            await importFeed();
            fakes.world.feeds[source.feed.url] = feedOf(['F2', 'F3', 'F4']);
        },
        act: () => importFeed(), again: () => importFeed()
    }
};
const claim = () => service.connections.claimPendingConnection({
    shopDomain: 'pending.myshopify.com', claimTokenHash: seeds.shopify_connections.find((c) => c._id === ID.connPending).claimTokenHash, ownerSub: ALICE.sub, ownerEmail: ALICE.email
});
const importFeed = async () => {
    const { ok, result, issues } = await service.importer.startImport('feed_p7', { trigger: 'manual' });
    assert.ok(ok, `${result} ${JSON.stringify(issues)}`);
    await service.feedPush;
    await idle(SHOP_A);
};

before(async () => {
    await backend.start();
    await require('../../src/db').close();
    proxy = await startProxy();
});
after(async () => {
    await comeBack().catch(() => {});
    await service.db.close();
    await backend.stop();
    proxy.close();
});

/** One round; `at` -1 runs undisturbed. */
async function round(work, name, at) {
    await reset();
    await work.prepare();
    steps = [];
    failAt = at;
    fault = FAULTS[name];
    const died = new Promise((r) => { service.killed = r; });
    let error;
    let left;
    await Promise.race([work.act().catch((e) => { error = e; }), died]);
    const seen = steps;
    steps = [];
    failAt = -1;
    proxy.disarm();
    if (service.dead) {
        await service.db.close();
        load();
        await service.jobs.failInterruptedRuns();
    } else {
        await idle(SHOP_A, SHOP_C);
        if (name === 'stopped for long') await wait(450);
        process.env.DATABASE_WAIT_MS = container ? '30000' : '5000';
        // What the store's owner sees before the next run: it is over, and run and store say the same.
        const id = work.connection === undefined ? ID.connA : work.connection;
        const runs = (await backend.dump('shopify_sync_jobs')).filter((run) => run.connectionId === id);
        const store = (await backend.dump('shopify_connections')).find((c) => c._id === id);
        const last = runs.at(-1)?.status;
        if (runs.some((run) => run.status === 'running')) left = 'a run is still running';
        else if (['done', 'failed'].includes(last) && store.lastSyncStatus !== last) left = `the run is ${last}, the store says ${store.lastSyncStatus}`;
    }
    await work.between?.();
    await work.again();
    // A token that could not be stored is stored in the background.
    for (let i = 0; i < 400 && work.not && (await backend.dump('shopify_connections')).some((c) => c.accessTokenEnc && decryptToken(c.accessTokenEnc) === `token-${SHOP_C}`); i++) await wait(10);
    return { seen, error, left, result: await look() };
}

/** Where two results differ, as `path: got, not wanted`. */
function differences(got, want, at = '') {
    if (JSON.stringify(got) === JSON.stringify(want)) return [];
    if (got && want && typeof got === 'object' && typeof want === 'object') {
        return [...new Set([...Object.keys(got), ...Object.keys(want)])].flatMap((k) => differences(got[k], want[k], `${at}.${k}`));
    }
    return [`${at}: ${JSON.stringify(got)?.slice(0, 160)}, not ${JSON.stringify(want)?.slice(0, 160)}`];
}

/** Faults a call waits out, so that the work itself does not even fail. */
const SHORT = new Set(['cut', 'lost commit', 'stopped', 'paused']);
const wanted = process.env.INTERRUPT;
const ALWAYS = new Set(['given up on', 'killed']);
for (const [title, work] of Object.entries(WORK)) {
    test(title, { timeout: 3_600_000 }, async (t) => {
        const calm = await round(work, 'cut', -1);
        assert.equal(calm.error, undefined, calm.error?.stack);
        const twice = calm.result.created.filter((sku, i, all) => all[i - 1] === sku);
        assert.deepEqual(twice, []);
        assert.equal(calm.result.unfinished, 0);
        t.diagnostic(`${calm.seen.length} steps: ${calm.seen.join(' ')}`);
        const names = Object.keys(FAULTS).filter((name) => !work.not?.includes(name) && (!container || ['stopped', 'paused'].includes(name)));
        const applies = (name, what) => {
            if (/^(POST|GET|DELETE) /.test(what)) return name === 'killed';
            return name !== 'lost commit' || !/\.(list|find|count)/.test(what);
        };
        for (const name of names) {
            if (wanted && wanted !== 'all' && wanted !== name) continue;
            await t.test(name, async () => {
                const wrong = [];
                for (const [at, what] of calm.seen.entries()) {
                    const inTurn = names.filter((n) => applies(n, what) && !ALWAYS.has(n));
                    if (!applies(name, what) || (!wanted && !ALWAYS.has(name) && inTurn[at % inTurn.length] !== name)) continue;
                    const { error, left, result } = await round(work, name, at);
                    const found = differences(result, calm.result);
                    if (SHORT.has(name) && error) found.unshift(`it failed: ${error.message}`);
                    if (left) found.unshift(left);
                    if (found.length) wrong.push(`step ${at} (${what}):\n    ${found.slice(0, 8).join('\n    ')}`);
                }
                assert.deepEqual(wrong, [], wrong.join('\n\n'));
            });
        }
    });
}

/* ── Whose listing is it? ── */

const isNew1 = (input) => /NEW-1/.test(JSON.stringify(input.variants));
const PUBLISHED = ['gid://shopify/Publication/10'];
/** What the merchant would notice on his own listing. */
const face = (p) => ({ publications: [...p.publications], pictures: p.media.length, ofVariants: p.variants.map((v) => v.media.nodes.length) });
const UNTOUCHED = { publications: [], pictures: 0, ofVariants: [0, 0] };
const lastRun = async () => (await backend.dump('shopify_sync_jobs')).findLast((j) => j.connectionId === ID.connA);
const told = async () => (await lastRun()).errors.filter((e) => /An earlier run was interrupted/.test(e.error)).map((e) => e.parentCode);
const news1 = () => [...fakes.store(SHOP_A).products.values()].find((p) => p.variants.some((v) => v.sku === 'NEW-1-S'));

/** The service dies as soon as `at(step)` is true, and is started again. */
async function pushAndDie(at) {
    const died = new Promise((r) => { service.killed = r; });
    fault = FAULTS.killed;
    dieAt = at;
    await Promise.race([push(), died]);
    dieAt = null;
    assert.ok(service.dead, 'it died');
    await service.db.close();
    load();
    await service.jobs.failInterruptedRuns();
}

/** The merchant's own listing: the same goods as our NEW-1, never published, without pictures. */
const merchants = (over = {}) => fakes.store(SHOP_A).addProduct('MINE', {
    title: 'NEW-1', status: 'DRAFT', variants: [{ sku: 'NEW-1-S', price: '1.00' }, { sku: 'NEW-1-L', price: '1.00' }], ...over
});

/** All the marks of a listing the portal makes for NEW-1. */
async function ourMarks() {
    await reset();
    await storeWithNews();
    await push();
    const { input } = fakes.outbound.find((o) => o.op === 'ProductSet' && isNew1(o.variables.input)).variables;
    assert.ok(input.tags.includes('portal-source:sc_feed'));
    return { title: input.title, vendor: input.vendor, tags: input.tags };
}

test('a listing the merchant made after our attempt failed is left alone, and the user is told once', { timeout: 300_000 }, async (t) => {
    const marks = await ourMarks();
    const cases = {
        'the same SKUs': {},
        'our title and vendor too, but not our tag': { ...marks, tags: [] },
        'a copy of one of our listings': { ...marks, title: `Copy of ${marks.title}` },
        'the tag of another source': { ...marks, tags: ['portal-source:sc_export'] },
        'made before our attempt': { ...marks, createdAt: new Date(Date.now() - 3_600_000) },
        'one more variant': { ...marks, variants: [{ sku: 'NEW-1-S' }, { sku: 'NEW-1-L' }, { sku: 'OWN-XL' }] }
    };
    for (const [what, own] of Object.entries(cases)) {
        await t.test(what, async () => {
            await reset();
            await storeWithNews();
            fakes.world.lose = (input) => isNew1(input) && 'request';
            await push();
            assert.equal(news1(), undefined);
            fakes.world.lose = null;
            const listing = merchants(own);
            const before = face(listing);
            await push();
            assert.deepEqual(face(listing), before);
            assert.deepEqual(await told(), ['NEW-1']);
            await push();
            assert.deepEqual([face(listing), await told()], [before, []]);
        });
    }
    await t.test('found by its barcode', async () => {
        await reset();
        await storeWithNews();
        const [doc] = (await backend.dump('external_products')).filter((p) => p.externalId === 'NEW-1');
        await backend.update('external_products', doc._id, { child_products: doc.child_products.map((v, i) => ({ ...v, ean_code: `38300000000${i}` })) });
        await pushAndDie((step) => step === 'productMap.saveUnfinished:done');
        assert.equal(news1(), undefined);
        const listing = merchants({ ...marks, variants: [{ sku: 'own-1', barcode: '383000000000' }, { sku: 'own-2', barcode: '383000000001' }] });
        await push();
        assert.deepEqual([face(listing), await told()], [UNTOUCHED, ['NEW-1']]);
    });
});

test('our own listing is finished when the answer to its creation was lost', async () => {
    await reset();
    await storeWithNews();
    fakes.world.lose = (input) => isNew1(input) && 'answer';
    await push();
    assert.deepEqual(face(news1()), UNTOUCHED);
    fakes.world.lose = null;
    await push();
    assert.deepEqual([face(news1()), await told()], [{ publications: PUBLISHED, pictures: 2, ofVariants: [1, 0] }, []]);
});

/** The store right after the first of our listings was made and its id stored, or later. */
async function diedAfterCreating(step) {
    await reset();
    await storeWithNews();
    await pushAndDie(step);
    const listing = [...fakes.store(SHOP_A).products.values()].find((p) => p.id.includes('new-NEW'));
    const { doc } = (await service.db.sql`SELECT doc FROM shopify_unfinished_products WHERE doc ->> 'productId' = ${listing.id}`)[0];
    return { listing, code: doc.parentCode };
}
const idStored = (step) => step === 'productMap.updateUnfinished:done';

test('a source that only syncs stock now neither publishes a half-made listing nor adds pictures', async () => {
    const { listing, code } = await diedAfterCreating(idStored);
    const before = face(listing);
    const conn = (await backend.dump('shopify_connections')).find((c) => c._id === ID.connA);
    await backend.update('shopify_connections', ID.connA, { config: { ...conn.config, scopes: conn.config.scopes.map((s) => (s.id === 'sc_feed' ? { ...s, ownership: 'stock_only' } : s)) } });
    await push();
    assert.deepEqual(face(listing), before);
    assert.ok((await told()).includes(code));
    await push();
    assert.deepEqual([face(listing), await told()], [before, []]);
});

test('a half-made listing the merchant deleted is not made again', async () => {
    const { listing } = await diedAfterCreating(idStored);
    fakes.store(SHOP_A).products.delete(listing.id);
    await push();
    assert.equal(fakes.store(SHOP_A).products.has(listing.id), false);
    const rows = (await backend.dump('shopify_product_map')).filter((m) => m.shopifyProductId === listing.id);
    assert.deepEqual([...new Set(rows.map((m) => m.state))], ['deleted_in_store']);
});

test('a half-made listing the merchant took off his channels stays off', async () => {
    // Its pictures come after all listings are made, so this is before them.
    const { listing } = await diedAfterCreating((step) => step === 'productMap.updateMany:done' && fakes.outbound.some((o) => o.op === 'Publish'));
    assert.deepEqual([listing.publications, listing.media.length], [PUBLISHED, 0]);
    listing.publications.length = 0;
    await push();
    assert.deepEqual([listing.publications.length, listing.media.length > 0], [0, true]);
});

test('a listing Shopify refused is not finished later, when the merchant has made one of his own', async () => {
    await reset();
    await storeWithNews();
    fakes.world.refuse = (input) => /NEW-1/.test(JSON.stringify(input.variants));
    await push();
    assert.equal((await service.db.sql`SELECT 1 FROM shopify_unfinished_products`).length, 0);
    const own = fakes.store(SHOP_A).addProduct('MINE', { title: 'Mine', status: 'DRAFT', variants: [{ sku: 'NEW-1-S', price: '1.00', compareAtPrice: '9.00' }, { sku: 'NEW-1-L', price: '1.00' }] });
    fakes.world.refuse = null;
    await push();
    assert.deepEqual([own.title, own.publications ?? [], own.media ?? []], ['Mine', [], []]);
});
