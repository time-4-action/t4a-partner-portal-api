/**
 * The database under test, behind four verbs: `start`, `seed`, `dump`, `stop`. Each test file gets a
 * database of its own on the server named by the environment and drops it at the end.
 */
const { randomBytes } = require('node:crypto');

const COLLECTIONS = [
    'products', 'external_products', 'own_sources', 'external_import_runs', 'export_configs', 'exports', 'categories',
    'ai_categorization_runs', 'aiAnalytics', 'activity_log', 'partner_activity', 'partner_notes', 'pnv_sync_runs',
    'scheduler_state', 'shopify_app_registrations', 'shopify_connections', 'shopify_product_map', 'shopify_sync_jobs'
];

const url = process.env.TEST_MONGO_URL;
if (!url) throw new Error('Set TEST_MONGO_URL (a throwaway MongoDB) to run the database tests.');
const name = `t4a8_${process.pid}_${randomBytes(3).toString('hex')}`;
process.env.MONGO_URI = url;
process.env.MONGO_DB_NAME = name;

const { ObjectId } = require('mongodb');
const mongo = require('../../src/services/db/mongo.service');

const HEX = /^[0-9a-f]{24}$/;
/** Fixtures write ids as hex strings; Mongo stores the two id fields as ObjectIds. */
const toMongo = (doc) => ({
    ...doc,
    ...(HEX.test(doc._id) ? { _id: new ObjectId(doc._id) } : {}),
    ...(HEX.test(doc.connectionId) ? { connectionId: new ObjectId(doc.connectionId) } : {})
});

module.exports = {
    COLLECTIONS,
    async start() {
        await mongo.connectToDb();
        await require('../../src/services/customExport.service').ensureIndexesAndMigrate();
        await require('../../src/services/shopify/shopifyConnection.service').ensureIndexes();
        await require('../../src/services/external/ownSource.service').ensureIndexes();
        await require('../../src/services/activity.service').ensureIndexes();
        await require('../../src/services/pnv/pnvScheduler.service').ensureIndexes();
    },
    async seed(collection, docs) {
        if (docs.length) await mongo.getDb().collection(collection).insertMany(docs.map(toMongo));
    },
    async dump(collection) { return mongo.getDb().collection(collection).find({}).sort({ $natural: 1 }).toArray(); },
    async clear() { for (const c of COLLECTIONS) await mongo.getDb().collection(c).deleteMany({}); },
    async stop() { await mongo.getDb().dropDatabase(); await mongo.getDb().client.close(); }
};
