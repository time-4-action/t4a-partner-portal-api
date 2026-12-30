/**
 * The database under test. Each test file gets a database of its own on the server named by the
 * environment and drops it at the end. With `TEST_BACKEND=mongo` the application runs on the MongoDB
 * repositories it used before, which shows that both databases give the same results.
 */
const { randomBytes } = require('node:crypto');

const COLLECTIONS = [
    'products', 'external_products', 'own_sources', 'external_import_runs', 'export_configs', 'exports', 'categories',
    'ai_categorization_runs', 'aiAnalytics', 'activity_log', 'partner_activity', 'partner_notes', 'pnv_sync_runs',
    'scheduler_state', 'shopify_app_registrations', 'shopify_connections', 'shopify_product_map', 'shopify_sync_jobs'
];
/** Working notes of a push; empty again after every complete run, so no scenario records them. */
const UNFINISHED = 'shopify_unfinished_products';
const name = `t4a8_${process.pid}_${randomBytes(3).toString('hex')}`;

function onPostgres() {
    const server = process.env.TEST_DATABASE_URL;
    if (!server) throw new Error('Set TEST_DATABASE_URL (a throwaway PostgreSQL server) to run the database tests.');
    const postgres = require('postgres').default;
    const url = new URL(server);
    url.pathname = `/${name}`;
    process.env.DATABASE_URL = url.href;
    const db = require('../../src/db');
    const tables = require('../../src/db/tables');
    const tableOf = (collection) => tables[collection === 'aiAnalytics' ? 'ai_analytics' : collection];
    const admin = async (statement) => {
        const connection = postgres(server, { max: 1, onnotice: () => {} });
        try { await connection.unsafe(statement); } finally { await connection.end(); }
    };
    return {
        async start() {
            await admin(`CREATE DATABASE ${name}`);
            await db.migrate();
        },
        seed: (collection, docs) => tableOf(collection).insertMany(docs),
        update: (collection, id, fields) => tableOf(collection).updateById(id, fields),
        dump: (collection) => tableOf(collection).find(),
        clear: () => db.sql`TRUNCATE ${db.sql([...COLLECTIONS.map((c) => tableOf(c).name), UNFINISHED])}`,
        async stop() {
            await db.close();
            await admin(`DROP DATABASE ${name} WITH (FORCE)`);
        }
    };
}

function onMongo() {
    const url = process.env.TEST_MONGO_URL;
    if (!url) throw new Error('Set TEST_MONGO_URL (a throwaway MongoDB) to run the database tests on MongoDB.');
    process.env.MONGO_URI = url;
    process.env.MONGO_DB_NAME = name;
    const { ObjectId } = require('mongodb');
    const repositories = require('../../scripts/mongo-migration/mongo-repositories');
    const own = require.resolve('../../src/repositories');
    require.cache[own] = { id: own, filename: own, loaded: true, exports: repositories, children: [], paths: [] };
    const { database } = repositories;
    const HEX = /^[0-9a-f]{24}$/;
    /** Fixtures write ids as hex strings; Mongo stores the two id fields as ObjectIds. */
    const toMongo = (doc) => ({
        ...doc,
        ...(HEX.test(doc._id) ? { _id: new ObjectId(doc._id) } : {}),
        ...(HEX.test(doc.connectionId) ? { connectionId: new ObjectId(doc.connectionId) } : {})
    });
    return {
        async start() {
            await database.connect();
            await database.prepare();
        },
        async seed(collection, docs) {
            if (docs.length) await database.collection(collection).insertMany(docs.map(toMongo));
        },
        update: (collection, _id, fields) => database.collection(collection).updateOne({ _id }, { $set: fields }),
        dump: (collection) => database.collection(collection).find({}).sort({ $natural: 1 }).toArray(),
        async clear() { for (const c of [...COLLECTIONS, UNFINISHED]) await database.collection(c).deleteMany({}); },
        async stop() {
            await database.collection('products').db.dropDatabase();
            await database.close();
        }
    };
}

module.exports = { COLLECTIONS, name, ...(process.env.TEST_BACKEND === 'mongo' ? onMongo() : onPostgres()) };
