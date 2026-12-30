const { MongoClient, ObjectId } = require('mongodb');

let client;
let db;

/** Opens the connection. Called once at startup, before anything else touches a repository. */
async function connect() {
    if (db) return;
    const uri = process.env.MONGO_URI;
    const name = process.env.MONGO_DB_NAME;
    if (!uri || !name) throw new Error('MONGO_URI and MONGO_DB_NAME must be set in environment variables.');
    // authSource comes from MONGO_URI (e.g. `?authSource=admin`). Do not override it here with the
    // database name — that points auth at the wrong database and breaks login.
    client = new MongoClient(uri);
    await client.connect();
    db = client.db(name);
}

/** @param {string} name @returns {import('mongodb').Collection} */
function collection(name) {
    if (!db) throw new Error('Database not initialized. Call connect first.');
    return db.collection(name);
}

const oid = (id) => (id instanceof ObjectId ? id : new ObjectId(String(id)));

const INDEXES = {
    export_configs: [[{ 'owner.sub': 1 }], [{ 'accessList.email': 1 }], [{ 'apiKeys.keyHash': 1 }, { sparse: true }]],
    shopify_connections: [[{ ownerSub: 1, shopDomain: 1 }, { unique: true }], [{ shopDomain: 1 }], [{ status: 1 }]],
    // An install the partner never finished is of no use after an hour.
    shopify_app_registrations: [[{ createdAt: 1 }, { expireAfterSeconds: 3600 }]],
    shopify_product_map: [[{ connectionId: 1, sku: 1 }], [{ connectionId: 1, parentCode: 1 }], [{ connectionId: 1, shopifyProductId: 1 }]],
    shopify_sync_jobs: [[{ connectionId: 1, status: 1 }], [{ nextAttemptAt: 1 }, { sparse: true }]],
    own_sources: [[{ ownerSub: 1, feedId: 1 }, { unique: true }], [{ feedId: 1 }, { unique: true }], [{ ownerSub: 1 }], [{ 'schedule.enabled': 1, nextRunAt: 1 }], [{ 'aiCategorization.exportIds': 1, 'aiCategorization.enabled': 1 }]],
    external_products: [[{ feedId: 1, externalId: 1 }, { unique: true }], [{ ownerSub: 1, feedId: 1 }], [{ feedId: 1, 'child_products.code': 1 }], [{ ownerSub: 1 }]],
    external_import_runs: [[{ feedId: 1, finishedAt: -1 }]],
    activity_log: [[{ ownerSub: 1, timestamp: -1 }], [{ ownerSub: 1, eventType: 1 }]],
    partner_activity: [[{ ownerSub: 1 }, { unique: true }]],
    partner_notes: [[{ ownerSub: 1, createdAt: -1 }]],
    pnv_sync_runs: [[{ startedAt: -1 }]]
};

/** Creates what the queries rely on. Safe to run at every start; a failure is logged, not fatal. */
async function prepare() {
    for (const [name, indexes] of Object.entries(INDEXES)) {
        for (const [keys, options] of indexes) {
            await collection(name).createIndex(keys, options)
                .catch((error) => console.error(`[db] index on ${name} failed:`, error.message));
        }
    }
}

async function ping() {
    if (!db) throw new Error('Database not initialized. Call connect first.');
    await db.admin().ping();
}

async function close() {
    await client?.close();
    client = undefined;
    db = undefined;
}

/** The driver itself waits for a database that is away. */
const keepTrying = (run) => run();

module.exports = { isDatabaseFailure: () => false, keepTrying, connect, prepare, ping, close, collection, oid };
