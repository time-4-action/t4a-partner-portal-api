/**
 * The database of the tests: a small in-memory stand-in for the MongoDB calls the services make, so
 * the tests stay offline. With `TEST_MONGO_URL` (a throwaway server) the same tests run on a real
 * MongoDB, which shows that the stand-in behaves like it.
 *
 * Require this file before anything from `src/`.
 */
const { ObjectId } = require('mongodb');

const NAME = `t4a39_${process.pid}`;
Object.assign(process.env, {
    ANTHROPIC_API_KEY: 'test',
    MONGO_URI: process.env.TEST_MONGO_URL || 'mongodb://127.0.0.1:1',
    MONGO_DB_NAME: NAME,
    SHOPIFY_TOKEN_ENC_KEY: 'a'.repeat(64),
    SHOPIFY_STATE_SECRET: 'state-secret',
    SHOPIFY_API_KEY: 'shared-client-id',
    SHOPIFY_API_SECRET: 'shared-client-secret',
    SHOPIFY_API_BASE_URL: 'https://api.example.test',
    SHOPIFY_PORTAL_RETURN_URL: 'https://portal.example.test/integrations/shopify',
    PARTNER_ADMIN_TOKEN: 'admin-token',
    WEBHOOK_API_KEY: 'webhook-key'
});

// ─── The stand-in ───────────────────────────────────────────────────────────

const clone = (v) => {
    if (Array.isArray(v)) return v.map(clone);
    if (v && typeof v === 'object' && !(v instanceof Date) && !(v instanceof ObjectId)) {
        return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, clone(x)]));
    }
    return v;
};
const plain = (v) => (v instanceof ObjectId ? v.toString() : v instanceof Date ? v.getTime() : v);
const same = (a, b) => (b === null ? a === undefined || a === null : plain(a) === plain(b));
const isOps = (v) => v && typeof v === 'object' && Object.keys(v).length > 0 && Object.keys(v).every((k) => k.startsWith('$'));

/** Every value at a dotted path; an array on the way fans out, as in MongoDB. */
function valuesAt(doc, path) {
    let found = [doc];
    for (const key of path.split('.')) {
        found = found.flatMap((v) => {
            if (Array.isArray(v)) return /^\d+$/.test(key) ? [v[key]] : v.map((x) => x?.[key]);
            return [v === null || v === undefined ? undefined : v[key]];
        });
    }
    return found.flatMap((v) => (Array.isArray(v) ? [v, ...v] : [v]));
}

const OPS = {
    $ne: (vs, x) => !vs.some((v) => same(v, x)),
    $in: (vs, x) => vs.some((v) => x.some((y) => same(v, y))),
    $nin: (vs, x) => !vs.some((v) => x.some((y) => same(v, y))),
    $exists: (vs, x) => vs.some((v) => v !== undefined) === x,
    $lt: (vs, x) => vs.some((v) => v !== undefined && v !== null && plain(v) < plain(x)),
    $elemMatch: (vs, x) => vs.some((v) => v && !Array.isArray(v) && typeof v === 'object' && matches(v, x))
};
function matches(doc, query) {
    return Object.entries(query).every(([key, want]) => {
        if (key === '$or') return want.some((q) => matches(doc, q));
        const values = valuesAt(doc, key);
        if (!isOps(want)) return values.some((v) => same(v, want));
        return Object.entries(want).every(([op, x]) => {
            if (!OPS[op]) throw new Error(`test store: ${op} is not supported`);
            return OPS[op](values, x);
        });
    });
}

function setAt(doc, path, value) {
    const keys = path.split('.');
    const last = keys.pop();
    let at = doc;
    for (const k of keys) at = (at[k] ??= {});
    if (value === undefined) delete at[last]; else at[last] = clone(value);
}
function applyUpdate(doc, update, query = {}) {
    for (const [op, fields] of Object.entries(update)) {
        for (const [path, value] of Object.entries(fields)) {
            if (path.includes('.$.')) {
                const [list, field] = path.split('.$.');
                const wanted = Object.fromEntries(Object.entries(query).filter(([k]) => k.startsWith(`${list}.`)).map(([k, v]) => [k.slice(list.length + 1), v]));
                const item = doc[list].find((x) => matches(x, wanted));
                if (item) setAt(item, field, value);
            } else if (op === '$set') setAt(doc, path, value);
            else if (op === '$unset') setAt(doc, path, undefined);
            else if (op === '$push') (doc[path] ??= []).push(clone(value));
            else if (op === '$pull') {
                const list = path.split('.').reduce((v, k) => v?.[k], doc);
                if (Array.isArray(list)) list.splice(0, list.length, ...list.filter((x) => !matches(x, value)));
            } else if (op !== '$setOnInsert') throw new Error(`test store: ${op} is not supported`);
        }
    }
}

function collectionOf(docs) {
    const first = (q) => docs.find((d) => matches(d, q));
    const update = (hits, change, q) => {
        for (const d of hits) applyUpdate(d, change, q);
        return { matchedCount: hits.length, modifiedCount: hits.length };
    };
    const insert = (doc) => {
        const stored = clone(doc);
        stored._id ??= new ObjectId();
        docs.push(stored);
        return { insertedId: stored._id };
    };
    const cursor = (hits) => ({
        sort(by) {
            const [[key, dir]] = Object.entries(by);
            return cursor([...hits].sort((a, b) => {
                const [x, y] = [plain(valuesAt(a, key)[0]) ?? 0, plain(valuesAt(b, key)[0]) ?? 0];
                return (x < y ? -1 : x > y ? 1 : 0) * dir;
            }));
        },
        limit: (n) => cursor(hits.slice(0, n)),
        project: () => cursor(hits),
        toArray: async () => hits.map(clone)
    });
    return {
        find: (q = {}) => cursor(docs.filter((d) => matches(d, q))),
        findOne: async (q, { sort } = {}) => (sort ? (await cursor(docs.filter((d) => matches(d, q))).sort(sort).toArray())[0] : clone(first(q))) ?? null,
        countDocuments: async (q = {}) => docs.filter((d) => matches(d, q)).length,
        insertOne: async (doc) => insert(doc),
        insertMany: async (list) => { list.forEach(insert); },
        async bulkWrite(ops) {
            let modifiedCount = 0;
            for (const { updateOne } of ops) modifiedCount += (await this.updateOne(updateOne.filter, updateOne.update, updateOne)).modifiedCount;
            return { modifiedCount };
        },
        async updateOne(q, change, { upsert } = {}) {
            const hit = first(q);
            if (hit) return update([hit], change, q);
            if (upsert) {
                const doc = { ...q };
                applyUpdate(doc, { $set: { ...change.$setOnInsert, ...change.$set } });
                insert(doc);
            }
            return { matchedCount: 0, modifiedCount: 0 };
        },
        updateMany: async (q, change) => update(docs.filter((d) => matches(d, q)), change, q),
        async findOneAndUpdate(q, change) {
            const hit = first(q);
            if (hit) applyUpdate(hit, change, q);
            return hit ? clone(hit) : null;
        },
        async findOneAndDelete(q) {
            const at = docs.findIndex((d) => matches(d, q));
            return at >= 0 ? docs.splice(at, 1)[0] : null;
        },
        async deleteOne(q) {
            const at = docs.findIndex((d) => matches(d, q));
            if (at >= 0) docs.splice(at, 1);
            return { deletedCount: at >= 0 ? 1 : 0 };
        },
        async deleteMany(q) {
            const kept = docs.filter((d) => !matches(d, q));
            const deletedCount = docs.length - kept.length;
            docs.splice(0, docs.length, ...kept);
            return { deletedCount };
        },
        createIndex: async () => {},
        aggregate: () => ({ toArray: async () => [] })
    };
}

const memory = new Map();
const inMemory = {
    collection(name) {
        if (!memory.has(name)) memory.set(name, []);
        return collectionOf(memory.get(name));
    }
};

const service = require.resolve('../../src/services/db/mongo.service');
if (!process.env.TEST_MONGO_URL) {
    require.cache[service] = { id: service, filename: service, loaded: true, children: [], paths: [], exports: { getDb: () => inMemory, connectToDb: async () => inMemory } };
}
const mongo = require(service);

// ─── What the tests use ─────────────────────────────────────────────────────

module.exports = {
    start: () => mongo.connectToDb(),
    /** Adds documents and returns the first one's id as a string. */
    async seed(collection, ...docs) {
        const withIds = docs.map((d) => ({ ...d, _id: d._id ? new ObjectId(d._id) : new ObjectId() }));
        await mongo.getDb().collection(collection).insertMany(withIds);
        return withIds[0]._id.toString();
    },
    /** Sets fields on the documents that match, for example an older date. */
    age: (collection, query, fields) => mongo.getDb().collection(collection).updateMany(query, { $set: fields }),
    rows: (collection, query = {}) => mongo.getDb().collection(collection).find(query).toArray(),
    async clear() {
        if (!process.env.TEST_MONGO_URL) return memory.clear();
        const db = mongo.getDb();
        for (const { name } of await db.listCollections().toArray()) await db.collection(name).deleteMany({});
    },
    async stop() {
        if (!process.env.TEST_MONGO_URL) return;
        await mongo.getDb().dropDatabase();
        await mongo.getDb().client.close();
    }
};
