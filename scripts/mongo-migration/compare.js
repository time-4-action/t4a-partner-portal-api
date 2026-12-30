/**
 * Compares every document of the two databases, and builds the same exports and the same Shopify push
 * data from both. Run after the copy, while nothing writes to either database:
 *
 *   MONGO_URI=... MONGO_DB_NAME=... DATABASE_URL=... node scripts/mongo-migration/compare.js
 *
 * It only reads. The repositories are wrapped so a write throws, and connections to any other host
 * than the two databases are refused, so nothing can reach Shopify, PNV, MetaKocka or a feed.
 * Exit code 0 only when everything is equal. The work happens in a child process, so running out of
 * memory is reported as a failure and not as silence.
 */
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

process.env.DATABASE_STATEMENT_TIMEOUT_MS = '0';

const { sql } = require('../../src/db');
const tables = require('../../src/db/tables');
const { plain, COLLECTION_OF } = require('./copy');

const SRC = path.join(__dirname, '..', '..', 'src');
const INDEX = path.join(SRC, 'repositories', 'index.js');
const READS = /^(list|find|count|search|summarise|top)/;

/** Refuses every connection except to the database servers. */
function guardNetwork(urls) {
    const hosts = new Set(urls.flatMap((url) => url.replace(/^[^/]*\/\//, '').replace(/[/?].*$/, '').split('@').at(-1).split(',').map((h) => h.replace(/:\d+$/, ''))));
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function guarded(...args) {
        const options = Array.isArray(args[0]) ? args[0][0] : typeof args[0] === 'object' ? args[0] : { port: args[0], host: args[1] };
        const host = options.host ?? 'localhost';
        if (!options.path && !hosts.has(host)) throw new Error(`Connection to ${host} refused: only the databases may be reached`);
        return connect.apply(this, args);
    };
}

const readOnly = (repositories) => Object.fromEntries(Object.entries(repositories).map(([name, repository]) => [name, name === 'database' ? {} : Object.fromEntries(
    Object.entries(repository).map(([method, run]) => [method, READS.test(method) ? run : () => { throw new Error(`${name}.${method} writes; the comparison only reads`); }])
)]));

/** Loads the services on the given repositories. `active()` makes a later `require` inside them find their own modules. */
function servicesOn(repositories) {
    const ofServices = (file) => file === INDEX || file.startsWith(path.join(SRC, 'services'));
    const drop = () => { for (const file of Object.keys(require.cache)) if (ofServices(file)) delete require.cache[file]; };
    drop();
    require.cache[INDEX] = { id: INDEX, filename: INDEX, loaded: true, exports: readOnly(repositories), children: [], paths: [] };
    const services = {
        repositories: readOnly(repositories),
        customExport: require('../../src/services/customExport.service'),
        products: require('../../src/services/product.service'),
        recharge: require('../../src/services/recharge.service'),
        sync: require('../../src/services/shopify/shopifySync.service')
    };
    const own = Object.entries(require.cache).filter(([file]) => ofServices(file));
    services.active = () => { drop(); for (const [file, module] of own) require.cache[file] = module; };
    return services;
}

/**
 * Every document of one collection against its row, whatever the service does with it: also stores
 * that are pending or in error, feed settings, runs and notes. Only ids and field names are reported.
 */
async function compareDocuments(source, table) {
    const wrong = [];
    let documents = 0;
    const check = async (batch) => {
        const rows = new Map((await sql`SELECT id, doc FROM ${sql(table.name)} WHERE id = ANY(${batch.map((b) => b.id)}::text[])`).map((r) => [r.id, asClient(table.read(r.doc))]));
        for (const { id, doc } of batch) {
            const row = rows.get(id);
            if (!row) wrong.push(`${id} is missing`);
            else if (!isDeepStrictEqual(row, doc)) wrong.push(`${id}: ${changedFields(doc, row)}`);
        }
    };
    let batch = [];
    for await (const { _id, ...rest } of source.find({}, { promoteLongs: false }).batchSize(200)) {
        documents += 1;
        batch.push({ id: String(_id), doc: asClient(plain(rest, '', () => {})) });
        if (batch.length === 200) { await check(batch); batch = []; }
    }
    if (batch.length) await check(batch);
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM ${sql(table.name)}`;
    if (n !== documents) wrong.push(`${n} rows for ${documents} documents`);
    return {
        name: `every document of ${source.collectionName}`, equal: !wrong.length, size: `${documents} documents`,
        detail: wrong.slice(0, 5).join('\n             ') + (wrong.length > 5 ? `\n             and ${wrong.length - 5} more` : '')
    };
}

const withoutTime = (text) => text.replace(/"generatedAt":"[^"]*"/g, '"generatedAt":""');
/** Dates as text and keys in one order, as an API client sees the data. */
const asClient = (value) => JSON.parse(JSON.stringify(value ?? null), (key, v) => (
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v
));

/** Everything to compare, as name → function on the services. */
async function plan({ repositories, sync }) {
    const checks = [
        ['catalogue', (s) => s.products.getAllProducts()],
        ['published catalogue', (s) => s.products.getAllProducts({ publishedOnly: true })],
        ['catalogue TSV', (s) => s.products.generateProductsTsv('none')],
        ['Recharge XML', (s) => s.recharge.generateRechargeXml()],
        ['pricelist names', async (s) => (await s.customExport.getDistinctPricelists()).sort((a, b) => (a.name < b.name ? -1 : 1))],
        ['category sets', (s) => s.repositories.categorySets.list()],
        ['categories', (s) => s.repositories.categories.list()]
    ];
    for (const set of await repositories.categorySets.list()) {
        checks.push([`TSV for category set ${set._id}`, (s) => s.products.generateProductsTsv(String(set._id))]);
    }
    const everyone = { sort: { field: '_id', descending: false }, limit: 1_000_000 };
    const configs = [];
    for (const { ownerSub } of await repositories.exportConfigs.countByOwner([])) {
        for (const config of await repositories.exportConfigs.list({ isActive: true, sub: ownerSub, ...everyone })) {
            if (!configs.some((c) => String(c._id) === String(config._id))) configs.push(config);
        }
    }
    for (const { _id } of configs) {
        const id = String(_id);
        checks.push(
            [`export ${id} settings`, (s) => s.repositories.exportConfigs.findById(id)],
            [`export ${id} CSV`, async (s) => (await s.customExport.generateCsvExport(id)).csv],
            [`export ${id} JSON`, async (s) => withoutTime(JSON.stringify(asClient(await s.customExport.generateJsonExport(id))))],
            [`export ${id} XML`, async (s) => (await s.customExport.generateXmlExport(id)).xml]
        );
    }
    for (const { feedId } of await repositories.ownSources.listAll()) {
        checks.push([`feed ${feedId} products`, (s) => s.repositories.externalProducts.listByFeed(feedId, 1_000_000)]);
    }
    const now = Date.now();
    for (const { _id } of await repositories.connections.listSyncable()) {
        const id = String(_id);
        checks.push([`store ${id} settings`, (s) => s.repositories.connections.findById(id)]);
        checks.push([`store ${id} product map`, async (s) => (await s.repositories.productMap.list(id)).sort((a, b) => (String(a._id) < String(b._id) ? -1 : 1))]);
        const count = sync.getScopeList(await repositories.connections.findById(id)).length;
        for (let i = 0; i < count; i++) checks.push([`store ${id} source ${i + 1} push`, (s) => pushData(s, id, i, now)]);
    }
    return checks;
}

/** What a sync of one source would send: items with stock, and price, compare-at and tags of every variant. */
async function pushData({ repositories, customExport, sync }, connectionId, index, now) {
    const connection = await repositories.connections.findById(connectionId);
    const scope = sync.getScopeList(connection)[index];
    const own = scope.type === 'own_source';
    const config = own ? null : await customExport.getExportConfigById(scope.exportConfigId);
    if (!own && !config) return 'its export configuration does not exist';
    const { products, items } = own ? await sync.buildExternalScope(scope.feedId) : await sync.buildScope(config);
    const prices = sync.resolvePriceOpts(sync.resolveScopeConfig(connection, scope));
    return {
        items,
        products: products.map((product) => ({
            product,
            tags: customExport.resolveTagsArray(product, own ? { filters: { aiExportId: scope.aiExportId } } : config),
            variants: (product.child_products?.length ? product.child_products : [product]).map((v) => ({
                code: v.code, price: sync.resolvePushPrice(v, prices, now), compareAt: sync.resolvePushCompareAt(v, prices, now)
            }))
        }))
    };
}

/** The first place two texts differ, without printing long content. */
function firstDifference(a, b) {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    const around = (s) => JSON.stringify(s.slice(Math.max(0, i - 40), i + 40));
    return `at character ${i}: MongoDB ${around(a)}, Postgres ${around(b)}`;
}
/** MongoDB promises no order for a list without a sort, so the same rows in another order are reported, not counted. */
const inOneOrder = (value) => {
    const sorted = (list) => list.map((v) => JSON.stringify(v)).sort();
    if (Array.isArray(value)) return sorted(value);
    return Array.isArray(value?.items) ? { items: sorted(value.items), products: sorted(value.products) } : value;
};
/** Settings of a store or an export hold tokens and key hashes, so only their field names are printed. */
const changedFields = (a, b) => `fields ${Object.keys({ ...a, ...b }).filter((k) => !isDeepStrictEqual(a?.[k], b?.[k])).join(', ')}`;

/** @param {(result: Object) => void} report called with each result as soon as it is there; nothing else is kept */
async function compare(mongoRepositories, postgresRepositories, report) {
    const outcome = async (services, build) => {
        try { return asClient(await build(services)); } catch (error) { return `failed: ${error.message}`; }
    };
    for (const table of Object.values(tables)) {
        report(await compareDocuments(mongoRepositories.database.collection(COLLECTION_OF[table.name] ?? table.name), table));
    }
    const sides = [servicesOn(mongoRepositories), servicesOn(postgresRepositories)];
    const [mongoChecks, postgresChecks] = [await plan(sides[0]), await plan(sides[1])];
    const builds = postgresChecks.map(([name]) => name);
    for (const [name] of postgresChecks) if (!mongoChecks.some(([n]) => n === name)) report({ name, equal: false, detail: 'only in Postgres' });
    for (const [name, build] of mongoChecks) {
        if (!builds.includes(name)) { report({ name, equal: false, detail: 'only in MongoDB' }); continue; }
        const answers = [];
        for (const services of sides) {
            services.active();
            answers.push(await outcome(services, build));
        }
        const [a, b] = answers;
        const same = isDeepStrictEqual(a, b);
        const equal = same || isDeepStrictEqual(inOneOrder(a), inOneOrder(b));
        const size = Array.isArray(a) ? `${a.length} rows` : typeof a === 'string' ? `${a.length} characters` : Array.isArray(a?.items) ? `${a.items.length} items` : '';
        const detail = same ? '' : equal ? 'the same rows in another order' : name.endsWith('settings') ? changedFields(a, b) : firstDifference(...[a, b].map((v) => (typeof v === 'string' ? v : JSON.stringify(v))));
        report({ name, equal, size, failed: typeof a === 'string' && a.startsWith('failed: ') ? a : undefined, detail });
    }
}

async function main() {
    const { MONGO_URI, MONGO_DB_NAME, DATABASE_URL } = process.env;
    if (!MONGO_URI || !MONGO_DB_NAME || !DATABASE_URL) {
        console.error('Usage: MONGO_URI=... MONGO_DB_NAME=... DATABASE_URL=... node scripts/mongo-migration/compare.js');
        return 2;
    }
    guardNetwork([MONGO_URI, DATABASE_URL]);
    // The services refuse to load without a key. Nothing here asks the model anything.
    process.env.ANTHROPIC_API_KEY = 'unused';
    const mongo = require('./mongo-repositories');
    const postgres = require('../../src/repositories');
    try {
        await mongo.database.connect();
        let all = 0;
        let different = 0;
        await compare(mongo, postgres, ({ name, equal, size, failed, detail }) => {
            all += 1;
            if (!equal) different += 1;
            console.log(`${equal ? 'equal    ' : 'DIFFERENT'}  ${name}${size ? ` (${size})` : ''}${detail ? `\n             ${detail}` : ''}${failed && equal ? `\n             both ${failed}` : ''}`);
        });
        console.log(`${all} comparisons, ${different} different.`);
        return different ? 1 : 0;
    } finally {
        await mongo.database.close();
        await postgres.database.close();
    }
}

module.exports = { compare };

if (require.main === module && !process.env.COMPARE_CHILD) {
    const { status, signal } = spawnSync(process.execPath, [...process.execArgv, __filename], { stdio: 'inherit', env: { ...process.env, COMPARE_CHILD: '1' } });
    if (status !== 0 && status !== 1 && status !== 2) {
        console.error(`\nFAILED: the comparison was ended by ${signal ?? `code ${status}`} before it was done, probably because it ran out of memory. Nothing is proven; give it more and run it again.`);
    }
    process.exitCode = status || (signal ? 1 : 0);
} else if (require.main === module) {
    main().then((code) => { process.exitCode = code; }, (error) => {
        console.error(`Failed: ${error.message}`);
        process.exitCode = 1;
    });
}
