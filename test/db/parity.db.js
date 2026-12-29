/**
 * Calls every repository on both databases with the same random data and the same arguments, and
 * compares the results and what is stored afterwards. The data leaves fields out, sets them to null
 * and mixes numbers with text, because that is where the two databases would differ.
 * `PARITY_SEED` repeats a failing run, `PARITY_ROUNDS` runs more of them.
 */
require('../support/env');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomInt } = require('node:crypto');

const mongoUrl = process.env.TEST_MONGO_URL;
const ROUNDS = Number(process.env.PARITY_ROUNDS || 8);
const START = Number(process.env.PARITY_SEED || randomInt(1e9));

/** Small seeded generator (mulberry32), so a seed gives the same data every time. */
function randomFrom(seed) {
    let a = seed;
    return () => {
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const NOTHING = Symbol('field left out');
const day = (n) => new Date(Date.UTC(2025, 0, n));

function generator(seed) {
    const random = randomFrom(seed);
    const pick = (list) => list[Math.floor(random() * list.length)];
    const some = (list) => list.filter(() => random() < 0.4);
    const maybe = (...values) => pick([NOTHING, null, ...values, ...values, ...values]);
    const doc = (fields) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== NOTHING));
    const many = (max, make) => Array.from({ length: Math.floor(random() * (max + 1)) }, make);
    let last = 0;
    const id = () => (0x6a0000000000 + (++last)).toString(16).padStart(24, '0');

    const TEXT = ['a', 'A', 'b', 'B1', 'č', 'Č', 'a.b', 'a b', '', '12', '100%', 'x_y'];
    /** The feed schema only lets non-empty text through. */
    const EXTERNAL_IDS = [...TEXT, 12].map((v) => (v === '' || typeof v !== 'string' ? `id ${v}` : v));
    const text = () => maybe(...TEXT, 12, 1.5);
    const name = () => maybe(...TEXT); // sorted by, and always text
    const flag = () => maybe(true, false);
    const date = () => maybe(day(1), day(2), day(3), day(40));
    const owner = () => pick(['auth0|a', 'auth0|b', 'auth0|c']);
    const sets = ['set1', 'set2', 'set3'];
    const category = () => doc({ exportId: pick(sets), categoryId: pick(['c1', 'c2']), categoryName: pick(['One', 'Two']), manual: maybe(true, false), contentHash: maybe('h1', 'h2') });
    const pricelist = () => many(3, () => doc({ name: maybe('RRP', 'VPC', 'Old'), vat: maybe(22, 9.5), price: maybe(10, 12.5), valid_from: date() }));
    const variant = () => doc({ code: text(), token: text(), ean_code: text(), product_name: text(), published: flag(), stock_amount: maybe(0, 3), pricelist: maybe(pricelist()) });
    const productFields = () => ({
        code: text(), token: text(), ean_code: text(), product_name: name(), active: flag(), published: flag(), contentHash: maybe('h1', 'h2'), stock_amount: maybe(0, 2, 3.75),
        child_products: maybe(many(3, variant)), ai_categories: pick([NOTHING, many(3, category), many(3, category)]), vendor: maybe('V'), tags: maybe(['t'])
    });
    const apiKey = (n) => ({ keyId: `k${n}-${last}`, keyHash: `hash${pick([1, 2, 3])}`, isActive: pick([true, false]), lastUsedAt: null });
    const scope = () => doc({ type: maybe('own_source', 'patrik'), feedId: maybe('f1', 'f2'), id: maybe('sc1', 'sc2') });
    const unique = (list, key) => [...new Map(list.map((d) => [key(d), d])).values()];

    const data = {
        products: many(14, () => ({ _id: id(), ...doc({ ...productFields(), pricelist: maybe(pricelist()) }) })),
        external_products: unique(many(14, () => ({ _id: id(), ...doc({ ...productFields(), child_products: maybe(many(3, () => doc({ ...variant(), pricelist: maybe([{ name: 'Feed', valid_from: '2025-01-02T00:00:00.000Z', price: 1 }]) }))), feedId: pick(['f1', 'f2', 'f3']), externalId: pick(EXTERNAL_IDS), importRunId: maybe('run1', 'run2'), importedAt: date() }) })), (d) => JSON.stringify([d.feedId, d.externalId])),
        own_sources: many(4, (_, i) => ({ _id: id(), ...doc({
            feedId: `f${i + 1}`, ownerSub: owner(), ownerEmail: maybe('a@example.com'), status: maybe('active', 'error', 'paused'), schedule: maybe({ enabled: true }, { enabled: true }, { enabled: false }, {}),
            nextRunAt: date(), lockedUntil: date(), runningBy: maybe('x'), createdAt: date(), health: pick([NOTHING, doc({ lastImportAt: date(), lastResult: maybe('ok', 'error') })]),
            aiCategorization: maybe(doc({ enabled: flag(), exportIds: maybe(some(sets)), exportId: maybe(...sets) }))
        }) })),
        external_import_runs: many(8, () => ({ _id: id(), ...doc({ feedId: pick(['f1', 'f2']), finishedAt: date(), result: maybe('ok') }) })),
        export_configs: many(8, () => ({ _id: id(), ...doc({
            name: maybe('One', 'one', 'Two'), preset: maybe('shopify', 'simple'), isActive: flag(), owner: maybe(doc({ sub: maybe('auth0|a', 'auth0|b'), email: maybe('a@example.com') })),
            accessList: pick([NOTHING, many(2, () => ({ email: pick(['a@example.com', 'b@example.com']), sub: pick([null, 'auth0|a', 'auth0|b']) }))]), apiKeys: pick([NOTHING, many(3, (_, n) => apiKey(n))]),
            createdAt: date(), updatedAt: date(), description: maybe('d', 'D', ''), filters: maybe({ minPrice: maybe(1, 2) === 1 ? 1 : 2 })
        }) })),
        exports: many(4, () => ({ _id: id(), ...doc({ name: text(), aiCategorizationEnabled: flag() }) })),
        categories: many(8, () => ({ _id: id(), ...doc({ exportId: maybe(...sets), label: name() }) })),
        ai_categorization_runs: many(4, () => ({ _id: id(), ...doc({ exportId: maybe(...sets), status: maybe('running', 'done'), startedAt: date() }) })),
        activity_log: many(20, () => ({ _id: id(), ...doc({ ownerSub: owner(), eventType: pick(['login', 'export_download']), timestamp: date(), resourceId: maybe('r1', 'r2') }) })),
        partner_activity: unique(many(4, () => ({ _id: id(), ...doc({ ownerSub: owner(), email: maybe('a@example.com'), lastActiveAt: date(), loginCount: pick([NOTHING, 1, 4]) }) })), (d) => d.ownerSub),
        partner_notes: many(6, () => ({ _id: id(), ...doc({ ownerSub: owner(), createdAt: date(), text: text() }) })),
        pnv_sync_runs: many(5, () => ({ _id: id(), ...doc({ startedAt: date(), result: maybe('ok') }) })),
        scheduler_state: [{ _id: 'job', ...doc({ nextRunAt: date(), lockedUntil: date(), runningBy: maybe('x'), lastStats: maybe({ a: 1 }) }) }],
        shopify_connections: unique(many(9, () => ({ _id: id(), ...doc({
            ownerSub: maybe('auth0|a', 'auth0|b'), shopDomain: pick(['one.example.com', 'two.example.com', 'three.example.com']), status: maybe('active', 'active', 'pending', 'uninstalled'), accessTokenEnc: maybe('enc'),
            claimTokenHash: maybe('h1', 'h2'), ownerEmail: maybe('a@example.com', 'b@example.com'), createdAt: date(), updatedAt: date(), installedAt: date(), lastSyncAt: date(), lastSyncStatus: maybe('ok', 'error'),
            apiKeys: pick([NOTHING, many(2, (_, n) => apiKey(n))]), config: doc({ exportConfigId: maybe('e1'), scope: maybe(scope()), scopes: maybe(many(3, scope)), priceFactor: maybe(1.2) })
        }) })), (d) => `${d.ownerSub ?? null} ${d.shopDomain}`),
        shopify_product_map: many(16, () => ({ _id: id(), ...doc({ connectionId: pick(['6b0000000000000000000001', '6b0000000000000000000002']), sku: pick([...TEXT, 12]), parentCode: text(), state: maybe('synced', 'error', 'deleted_in_store'), shopifyProductId: maybe('p1', 'p2') }) })),
        shopify_sync_jobs: many(10, () => ({ _id: id(), ...doc({
            connectionId: pick(['6b0000000000000000000001', '6b0000000000000000000002']), status: maybe('running', 'done'), startedAt: date(), scopeIds: maybe(some(['sc1', 'sc2'])), scopes: maybe(many(2, scope))
        }) }))
    };
    return { random, pick, some, many, data, TEXT, sets, date, category, doc, text, productFields, owner };
}

const started = Date.now();
/** Dates written by the call are "now"; ids of new rows are random. */
const comparable = (value, known) => JSON.parse(JSON.stringify(value ?? null, function replace(key, v) {
    const raw = this[key];
    if (raw instanceof Date) return raw.getTime() >= started ? 'NOW' : { $date: raw.toISOString() };
    if (key === '_id' && typeof v === 'string' && /^[0-9a-f]{24}$/.test(v) && !known.has(v)) return 'NEW';
    if (v && typeof v === 'object' && !Array.isArray(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));
    return v;
}));
const unordered = (list) => (Array.isArray(list) ? list.map((d) => JSON.stringify(d)).sort() : list);

/** Every call to compare. `by` names the field an ordered list is sorted on; ties have no order. */
function calls(g) {
    const { pick, some, many, data, TEXT, sets, date, category, doc, productFields, owner } = g;
    const idOf = (collection) => (data[collection].length ? pick(data[collection])._id : '6c0000000000000000000009');
    const value = () => pick([...TEXT, 'B', 'zz']);
    const anyDate = () => pick([day(1), day(2), day(5), day(60)]);
    const cid = pick(['6b0000000000000000000001', '6b0000000000000000000002']);
    const scope = { publishedOnly: pick([true, false]) };
    const words = pick([['a'], ['b', 'A'], [''], ['č'], ['%'], ['.'], ['_', 'x']]);
    const email = pick(['a@example.com', 'b@example.com', 'c@example.com']);
    const sort = { field: pick(['createdAt', 'name', 'description', 'isActive', 'owner.email', 'filters.minPrice', '_id', 'nope']), descending: pick([true, false]) };
    const key = () => ({ keyId: 'new', keyHash: 'hash9', isActive: true, createdAt: day(1), lastUsedAt: null });
    const keyIdOf = (collection) => pick(data[collection].flatMap((d) => d.apiKeys ?? []).map((k) => k.keyId).concat('none'));
    const visible = () => pick([null, [], ['f1'], ['f1', 'f2']]);
    const reads = [
        ['products', 'listAll'], ['products', 'listPublished'], ['products', 'listActive'], ['products', 'listNotSwitchedOff'],
        ['products', 'search', value(), words, scope], ['products', 'search', words.join(' '), words, scope],
        ['products', 'listForOverview', { by: 'product_name' }], ['products', 'listByCodes', some([...TEXT, 12])], ['products', 'listWithoutAiCategory', pick(sets)],
        ['products', 'listPricelists', { by: 'valid_from' }],
        ['externalProducts', 'listPublished', pick(['f1', 'f2'])], ['externalProducts', 'listByFeed', 'f1', 100, { by: 'product_name' }], ['externalProducts', 'countByFeed', 'f1'],
        ['externalProducts', 'listForOverview', pick(sets), some(['f1', 'f2']), visible(), { by: 'product_name' }], ['externalProducts', 'listByCodes', owner(), ['f1', 'f2'], some([...TEXT, 12])],
        ['externalProducts', 'listNeedingAiCategory', 'f1', pick(sets)],
        ['ownSources', 'findByFeedId', pick(['f1', 'f9'])], ['ownSources', 'listByOwner', owner(), { by: 'createdAt' }], ['ownSources', 'listAll', { by: 'health.lastImportAt' }],
        ['ownSources', 'listFeedIdsForAiExport', pick(sets)],
        ['importRuns', 'listByFeed', 'f1', 100, { by: 'finishedAt' }], ['importRuns', 'listRecent', 100, { by: 'finishedAt' }], ['pnvRuns', 'listRecent', 100, { by: 'startedAt' }],
        ['categorySets', 'list'], ['categorySets', 'listAiEnabled'], ['categorySets', 'findById', idOf('exports')],
        ['categories', 'list'], ['categories', 'listBySet', pick(sets)], ['categories', 'listBySetInLabelOrder', pick(sets), { by: 'label' }],
        ['exportConfigs', 'findById', idOf('export_configs')], ['exportConfigs', 'findActiveById', idOf('export_configs')],
        ['exportConfigs', 'list', { isActive: pick([true, false]), preset: pick([undefined, 'shopify']), sub: pick([undefined, 'auth0|a']), email: pick([undefined, email]), sort, limit: 100 }, { by: sort.field }],
        ['exportConfigs', 'countByOwner', some(['auth0|a', 'auth0|b']), { without: 'email' }], ['exportConfigs', 'listForPartner', owner()],
        ['partnerNotes', 'list', owner(), { by: 'createdAt' }],
        ['activity', 'findPartner', owner()], ['activity', 'listPartners', some(['auth0|a', 'auth0|b'])], ['activity', 'listEvents', owner(), 100, pick([undefined, 'login']), { by: 'timestamp' }],
        ['activity', 'countEventsByPartner', 'login', anyDate(), some(['auth0|a', 'auth0|b'])], ['activity', 'countEventsByPartnerAndType', some(['auth0|a', 'auth0|b']), { by: 'count' }],
        ['activity', 'topResources', owner(), 'export_download', anyDate(), 5, { by: 'count' }],
        ['connections', 'findById', idOf('shopify_connections')], ['connections', 'findPending', 'one.example.com', 'h1'],
        ['connections', 'listByShop', 'one.example.com'], ['connections', 'listPendingBefore', anyDate()], ['connections', 'listByOwner', owner(), { by: 'installedAt' }],
        ['connections', 'listSyncable'], ['connections', 'listSyncableByFeed', pick(['f1', 'f2'])],
        ['connections', 'summariseByOwner', some(['auth0|a', 'auth0|b']), { without: ['email', 'lastSyncStatus'] }], ['ownSources', 'summariseByOwner', some(['auth0|a', 'auth0|b']), { without: ['email', 'lastResult'] }],
        ['productMap', 'list', cid], ['productMap', 'listByState', cid, 'synced'], ['productMap', 'listByShopifyProducts', cid, ['p1']], ['productMap', 'countByState', cid],
        ['syncJobs', 'findById', idOf('shopify_sync_jobs')], ['syncJobs', 'listByConnections', [cid], 100, { by: 'startedAt' }], ['syncJobs', 'listByScope', cid, pick(['sc1', 'sc2']), 100, { by: 'startedAt' }],
        ['schedulerState', 'find', 'job']
    ];
    const incoming = () => many(8, () => doc({ ...productFields(), code: pick([...TEXT, 'new1', 'new2', 12]), ai_categories: NOTHING }));
    const rows = () => many(8, () => ({ sku: pick([...TEXT, 'new', 12]), parentCode: value(), state: 'synced' }));
    const distinct = (list, k) => [...new Map(list.map((d) => [d[k], d])).values()];
    const writes = [
        ['products', 'upsertByCode', incoming()], ['products', 'deactivateMissing', some([...TEXT, 12])], ['products', 'addAiCategories', many(5, () => ({ code: value(), category: category() }))],
        ['products', 'replaceAiCategory', idOf('products'), pick(sets), pick([null, category()])], ['products', 'clearAiCategories', pick(sets)],
        ['externalProducts', 'upsertMany', pick(['f1', 'f9']), 'auth0|a', 'run3', distinct(incoming().map((d) => ({ ...d, child_products: [], externalId: d.code })), 'externalId')],
        ['externalProducts', 'zeroStockMissingFromRun', 'f1', 'run1'], ['externalProducts', 'delistMissingFromRun', 'f2', 'run2'],
        ['externalProducts', 'replaceAiCategories', 'f1', many(4, () => ({ code: value(), category: category() }))], ['externalProducts', 'clearAiCategories', pick(sets), visible()], ['externalProducts', 'replaceAiCategory', idOf('external_products'), pick(sets), pick([null, category()]), visible()], ['externalProducts', 'deleteByFeed', 'f3'],
        ['ownSources', 'update', pick(['f1', 'f9']), { 'health.lastError': 'e', 'health.lastImportAt': day(9), status: null, nothing: undefined }], ['ownSources', 'remove', 'f2'],
        ['categories', 'updateLabel', idOf('categories'), 'new'], ['categories', 'remove', idOf('categories')], ['categories', 'removeBySet', pick(sets)], ['categories', 'insertMany', [{ exportId: 'set1', label: 'n' }, { exportId: 'set1' }]],
        ['categorySets', 'update', idOf('exports'), { name: 'n' }], ['categorySets', 'insert', { name: 'x', roles: [] }], ['categorySets', 'remove', idOf('exports')],
        ['aiRuns', 'setProgress', pick([...sets, 'new']), { status: 'running', total: 3 }], ['aiRuns', 'failRunning', 'gone'],
        ['exportConfigs', 'backfillOwners'], ['exportConfigs', 'addAccess', idOf('export_configs'), { email, sub: null }], ['exportConfigs', 'removeAccess', idOf('export_configs'), email],
        ['exportConfigs', 'addApiKey', idOf('export_configs'), key()], ['exportConfigs', 'updateApiKey', idOf('export_configs'), keyIdOf('export_configs'), { isActive: false }],
        ['exportConfigs', 'update', idOf('export_configs'), { name: 'n', filters: { a: undefined } }], ['exportConfigs', 'remove', idOf('export_configs')],
        ['activity', 'touch', pick(['auth0|a', 'auth0|new']), 'n@example.com', pick([1000, 1e13])],
        ['schedulerState', 'claimDue', 'job', anyDate(), day(90), 'me'], ['schedulerState', 'releaseLock', 'job'], ['schedulerState', 'claimNow', 'job', anyDate(), day(90), 'me'],
        ['schedulerState', 'save', 'job', { a: 1 }, { b: 2 }], ['schedulerState', 'save', 'job2', { a: 1 }, { b: 2 }], ['schedulerState', 'ensure', 'job2', { c: 1 }],
        ['connections', 'unlinkFeed', pick(['f1', 'f2'])], ['connections', 'savePending', 'one.example.com', { status: 'pending', claimTokenHash: 'n' }, { config: {} }],
        ['connections', 'update', idOf('shopify_connections'), { 'config.priceFactor': null, 'config.titlePrefix': 'T', updatedAt: day(9) }],
        ['connections', 'addApiKey', idOf('shopify_connections'), key()], ['connections', 'updateApiKey', idOf('shopify_connections'), keyIdOf('shopify_connections'), { isActive: false, revokedAt: day(3) }],
        ['connections', 'claimPending', idOf('shopify_connections'), { status: 'active' }], ['connections', 'mergePending', idOf('shopify_connections'), '6c0000000000000000000009', { status: 'active' }],
        ['connections', 'markUninstalled', 'two.example.com'], ['connections', 'removeByShop', 'three.example.com'], ['connections', 'remove', idOf('shopify_connections')], ['connections', 'removePending', idOf('shopify_connections')],
        ['productMap', 'upsertMany', cid, distinct(rows(), 'sku')], ['productMap', 'updateMany', cid, distinct(rows(), 'sku').map(({ sku }) => ({ sku, fields: { state: 'error', lastPushedAt: day(4) } }))],
        ['productMap', 'updateBySkus', cid, some([...TEXT, 12]), { state: 'x' }], ['productMap', 'updateByParents', cid, some([...TEXT, 12]), 'synced', { recreate: true }],
        ['productMap', 'removeBySkus', cid, some([...TEXT, 12])], ['syncJobs', 'failRunning', 'gone', pick([undefined, cid])], ['syncJobs', 'update', idOf('shopify_sync_jobs'), { status: 'done', error: null }],
        ['productMap', 'removeByConnection', cid], ['syncJobs', 'removeByConnection', cid]
    ];
    // Any order of writes must work, so shuffle them.
    for (let i = writes.length - 1; i > 0; i--) {
        const j = Math.floor(g.random() * (i + 1));
        [writes[i], writes[j]] = [writes[j], writes[i]];
    }
    return { reads, writes };
}

/** `claimPending` and `mergePending` are only there for whoever holds the shop. */
const call = (repository, method, args) => (repository[method] ? repository[method](...args) : repository.withShop('one.example.com', (rows, shop) => shop[method](...args)));

const COUNTS_ONLY = new Set(['update', 'removeByConnection', 'setProgress', 'updateMany', 'save', 'ensure', 'backfillOwners']);

/** Seeds that once showed a difference; they run every time. */
const FOUND = [426520007]; // two AI categories for one code in one batch

test('both databases give the same results', { skip: mongoUrl ? false : 'needs TEST_MONGO_URL' }, async () => {
    process.env.TEST_BACKEND = '';
    const pg = require('../support/backend');
    const { ObjectId } = require('mongodb');
    process.env.MONGO_URI = mongoUrl;
    process.env.MONGO_DB_NAME = pg.name;
    const onMongo = require('../../scripts/mongo-migration/mongo-repositories');
    const onPostgres = require('../../src/repositories');
    await pg.start();
    await onMongo.database.connect();
    await onMongo.database.prepare();
    const HEX = /^[0-9a-f]{24}$/;
    const toMongo = (d) => ({ ...d, _id: HEX.test(d._id) ? new ObjectId(d._id) : d._id, ...(d.connectionId ? { connectionId: new ObjectId(d.connectionId) } : {}) });
    try {
        for (const seed of [...FOUND, ...Array.from({ length: ROUNDS }, (_, i) => START + i)]) {
            const g = generator(seed);
            const known = new Set(Object.values(g.data).flat().map((d) => d._id));
            await pg.clear();
            for (const c of pg.COLLECTIONS) {
                await onMongo.database.collection(c).deleteMany({});
                if (g.data[c]?.length) await onMongo.database.collection(c).insertMany(g.data[c].map(toMongo));
                await pg.seed(c, structuredClone(g.data[c] ?? []));
            }
            const { reads, writes } = calls(g);
            const run = async ([repository, method, ...args]) => {
                const last = args.at(-1);
                const rule = last && typeof last === 'object' && ('by' in last || 'without' in last) ? args.pop() : {};
                const outcome = async (repositories) => {
                    try { return comparable(await call(repositories[repository], method, structuredClone(args)), known); } catch (error) { return `threw ${error.name}`; }
                };
                const [want, got] = [await outcome(onMongo), await outcome(onPostgres)];
                const where = `seed ${seed}: ${repository}.${method}(${JSON.stringify(args)})`;
                if (rule.by) {
                    const keyOf = (d) => rule.by.split('.').reduce((v, k) => v?.[k], d) ?? null;
                    assert.deepEqual(got.map?.(keyOf), want.map?.(keyOf), `${where} order`);
                }
                if ((COUNTS_ONLY.has(method) || `${repository}.${method}` === 'productMap.upsertMany') && !(want && want._id)) return;
                const strip = (d) => { if (rule.without && Array.isArray(d)) for (const row of d) for (const k of [rule.without].flat()) delete row[k]; return d; };
                assert.deepEqual(unordered(strip(got)), unordered(strip(want)), where);
            };
            for (const read of reads) await run(read);
            for (const write of writes) {
                const collectionsBefore = `seed ${seed}: after ${write[0]}.${write[1]}(${JSON.stringify(write.slice(2))})`;
                await run(write);
                for (const c of pg.COLLECTIONS) {
                    const want = comparable(await onMongo.database.collection(c).find({}).sort({ $natural: 1 }).toArray(), known);
                    const got = comparable(await pg.dump(c), known);
                    assert.deepEqual(unordered(got), unordered(want), `${collectionsBefore} ${c}`);
                }
            }
        }
    } finally {
        await onMongo.database.collection('products').db.dropDatabase();
        await onMongo.database.close();
        await pg.stop();
    }
});
