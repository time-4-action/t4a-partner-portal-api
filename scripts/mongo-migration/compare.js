/**
 * Builds the same exports and the same Shopify push data from MongoDB and from Postgres and compares
 * them. Run after the copy, while nothing writes to either database:
 *
 *   MONGO_URI=... MONGO_DB_NAME=... DATABASE_URL=... node scripts/mongo-migration/compare.js
 *
 * It only reads. The repositories are wrapped so a write throws, and connections to any other host
 * than the two databases are refused, so nothing can reach Shopify, PNV, MetaKocka or a feed.
 * Exit code 0 only when everything is equal.
 */
const net = require('node:net');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

process.env.DATABASE_STATEMENT_TIMEOUT_MS = '0';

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

/** Loads the services afresh on the given repositories. */
function servicesOn(repositories) {
    for (const file of Object.keys(require.cache)) if (file.startsWith(path.join(SRC, 'services'))) delete require.cache[file];
    require.cache[INDEX] = { id: INDEX, filename: INDEX, loaded: true, exports: readOnly(repositories), children: [], paths: [] };
    return {
        repositories: readOnly(repositories),
        customExport: require('../../src/services/customExport.service'),
        products: require('../../src/services/product.service'),
        recharge: require('../../src/services/recharge.service'),
        sync: require('../../src/services/shopify/shopifySync.service')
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

async function compare(mongoRepositories, postgresRepositories) {
    const outcome = async (services, build) => {
        try { return asClient(await build(services)); } catch (error) { return `failed: ${error.message}`; }
    };
    const results = [];
    // One set of services at a time: they are loaded from the same files.
    const run = async (repositories, checks) => {
        const services = servicesOn(repositories);
        const answers = [];
        for (const [, build] of checks ?? await plan(services)) answers.push(await outcome(services, build));
        return answers;
    };
    const mongoChecks = await plan(servicesOn(mongoRepositories));
    const postgresChecks = await plan(servicesOn(postgresRepositories));
    const names = mongoChecks.map(([name]) => name);
    const other = postgresChecks.map(([name]) => name);
    for (const name of new Set([...names, ...other])) {
        if (!names.includes(name) || !other.includes(name)) results.push({ name, equal: false, detail: `only in ${names.includes(name) ? 'MongoDB' : 'Postgres'}` });
    }
    const shared = mongoChecks.filter(([name]) => other.includes(name));
    const fromMongo = await run(mongoRepositories, shared);
    const fromPostgres = await run(postgresRepositories, shared);
    shared.forEach(([name], i) => {
        const [a, b] = [fromMongo[i], fromPostgres[i]];
        const same = isDeepStrictEqual(a, b);
        const equal = same || isDeepStrictEqual(inOneOrder(a), inOneOrder(b));
        const size = Array.isArray(a) ? `${a.length} rows` : typeof a === 'string' ? `${a.length} characters` : Array.isArray(a?.items) ? `${a.items.length} items` : '';
        const detail = same ? '' : equal ? 'the same rows in another order' : name.endsWith('settings') ? changedFields(a, b) : firstDifference(...[a, b].map((v) => (typeof v === 'string' ? v : JSON.stringify(v))));
        results.push({ name, equal, size, failed: typeof a === 'string' && a.startsWith('failed: ') ? a : undefined, detail });
    });
    return results;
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
        const results = await compare(mongo, postgres);
        for (const { name, equal, size, failed, detail } of results) {
            console.log(`${equal ? 'equal    ' : 'DIFFERENT'}  ${name}${size ? ` (${size})` : ''}${detail ? `\n             ${detail}` : ''}${failed && equal ? `\n             both ${failed}` : ''}`);
        }
        const different = results.filter((r) => !r.equal).length;
        console.log(`${results.length} comparisons, ${different} different.`);
        return different ? 1 : 0;
    } finally {
        await mongo.database.close();
        await postgres.database.close();
    }
}

module.exports = { compare };

if (require.main === module) {
    main().then((code) => { process.exitCode = code; }, (error) => {
        console.error(`Failed: ${error.message}`);
        process.exitCode = 1;
    });
}
