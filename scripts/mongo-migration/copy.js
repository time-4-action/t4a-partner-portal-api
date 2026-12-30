/**
 * The one-time copy of this service's data from MongoDB to Postgres. Run by hand at go-live:
 *
 *   MONGO_URI=... MONGO_DB_NAME=... DATABASE_URL=... node scripts/mongo-migration/copy.js [--dry-run]
 *
 * It reads MongoDB and writes Postgres, and loads nothing else of the service: no scheduler, no HTTP
 * client, no Shopify. It cannot send anything.
 *
 * Everything happens in one transaction, and every document is read back and compared before it
 * commits. A dry run does the same work and rolls back. A real run first takes away the mark
 * `copy_finished` of an earlier one, so the service cannot start until this one is done.
 *
 * Can run again as long as the service has not worked on the database. What the last run wrote is
 * remembered in `mongo_copy`; when a row was changed, created or deleted since, nothing is written
 * and the counts are shown. Then the copy needs a new, empty database.
 *
 * Documents with missing fields or unusual values are copied and listed by collection and id, never
 * with their values. Exit code 0 only when every document arrived.
 */
const { isDeepStrictEqual } = require('node:util');
const { MongoClient } = require('mongodb');
const { sql, lock, withoutTimeLimit, applyMigrations, close } = require('../../src/db');
const tables = require('../../src/db/tables');
const { json } = require('../../src/db/table');
const { encode } = require('../../src/db/document');

/** Collections that keep their name; only the usage log is renamed. */
const COLLECTION_OF = { ai_analytics: 'aiAnalytics' };
/** A document without one of these is copied, but nothing can find it by that field. */
const EXPECTED = {
    products: ['code'], external_products: ['feedId', 'externalId', 'ownerSub'], own_sources: ['feedId', 'ownerSub'],
    external_import_runs: ['feedId'], export_configs: ['name', 'owner', 'isActive'], categories: ['exportId', 'label'],
    ai_categorization_runs: ['exportId'], activity_log: ['ownerSub', 'eventType', 'timestamp'], partner_activity: ['ownerSub'],
    partner_notes: ['ownerSub', 'createdAt'], shopify_app_registrations: ['createdAt'], shopify_connections: ['shopDomain', 'status'],
    shopify_product_map: ['connectionId', 'sku'], shopify_sync_jobs: ['connectionId', 'status', 'startedAt']
};
/** MongoDB never enforced these, so more than one row is possible; the service uses the oldest. */
const ONE_PER = { products: ['code'], shopify_product_map: ['connection_id', 'sku'], ai_categorization_runs: ['export_id'] };
const BATCH = 500;

class Rollback extends Error {}

/** A BSON value as plain data. `note(text)` reports what does not exist in Postgres as it was. */
function plain(value, path, note) {
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (value === undefined) return null;
    if (typeof value === 'string') {
        const [clean] = JSON.parse(encode([value]));
        if (clean !== value) note(`\`${path}\` holds characters Postgres cannot store; they became U+FFFD`);
        return clean;
    }
    if (value instanceof Date) {
        if (!Number.isNaN(value.getTime())) return value;
        note(`\`${path}\` is an invalid date; it became 1970-01-01`);
        return new Date(0);
    }
    if (Array.isArray(value)) return value.map((v) => plain(v, `${path}[]`, note));
    if (value._bsontype === 'ObjectId') return value.toHexString();
    if (value._bsontype === 'Long' || value._bsontype === 'Decimal128') {
        const number = Number(value.toString());
        if (value._bsontype === 'Decimal128' || !Number.isSafeInteger(number)) note(`\`${path}\` is a ${value._bsontype}; it became an ordinary number`);
        return number;
    }
    if (value._bsontype) throw new Error(`\`${path}\` is a ${value._bsontype}, which this script does not know how to copy`);
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
        throw new Error(`\`${path}\` is a ${value.constructor?.name}, which this script does not know how to copy`);
    }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v, path ? `${path}.${k}` : k, note)]));
}

/** Paths where the row read back is not what was sent. A date that only changed type is told apart. */
function differences(sent, got, path = '') {
    if (isDeepStrictEqual(sent, got)) return [];
    if ((sent instanceof Date) !== (got instanceof Date) && JSON.stringify(sent) === JSON.stringify(got)) {
        return [{ path, harmless: sent instanceof Date ? 'is a date that the service will read as text' : 'is text that the service will read as a date' }];
    }
    const nested = (v) => v !== null && typeof v === 'object' && !(v instanceof Date);
    if (nested(sent) && nested(got) && Array.isArray(sent) === Array.isArray(got)) {
        const keys = [...new Set([...Object.keys(sent), ...Object.keys(got)])];
        const found = keys.flatMap((k) => differences(sent[k], got[k], Array.isArray(sent) ? `${path}[]` : path ? `${path}.${k}` : k));
        if (found.length) return found;
    }
    return [{ path }];
}

/** Copies one collection inside the transaction. */
async function copyCollection(tx, source, table, report) {
    const { name } = table;
    const staging = `copy_${name}`;
    const notes = new Map();
    const note = (text, id) => {
        const entry = notes.get(text) ?? notes.set(text, { count: 0, ids: [] }).get(text);
        entry.count += 1;
        if (entry.ids.length < 5 && !entry.ids.includes(id)) entry.ids.push(id);
    };
    const errors = [];
    const result = { collection: source.collectionName, table: name, documents: 0, notes, errors };
    report.push(result);

    await tx`CREATE TEMP TABLE ${sql(staging)} (id text PRIMARY KEY, n bigint NOT NULL, doc jsonb NOT NULL) ON COMMIT DROP`;

    const write = async (batch) => {
        if (!batch.length) return;
        await tx`
            INSERT INTO ${sql(staging)} (id, n, doc)
            SELECT e->>'id', (e->>'n')::bigint, e->'doc' FROM jsonb_array_elements(${json(batch)}) AS e`;
        const rows = await tx`SELECT id, doc FROM ${sql(staging)} WHERE id = ANY(${batch.map((b) => b.id)}::text[])`;
        const stored = new Map(rows.map((r) => [r.id, table.read(r.doc)]));
        for (const { id, doc } of batch) {
            for (const { path, harmless } of differences(doc, stored.get(id))) {
                if (harmless) note(`\`${path}\` ${harmless}`, id);
                else errors.push(`${id}: \`${path}\` reads back different`);
            }
        }
    };

    let batch = [];
    for await (const { _id, ...rest } of source.find({}, { promoteLongs: false }).sort({ $natural: 1 })) {
        result.documents += 1;
        const id = _id?._bsontype === 'ObjectId' ? _id.toHexString() : String(_id);
        if (typeof _id !== 'string' && _id?._bsontype !== 'ObjectId') note('the id is neither an ObjectId nor text; it became text', id);
        try {
            const doc = plain(rest, '', (text) => note(text, id));
            for (const field of EXPECTED[name] ?? []) if (doc[field] === undefined || doc[field] === null) note(`no \`${field}\``, id);
            batch.push({ id, n: result.documents, doc });
        } catch (error) {
            errors.push(`${id}: ${error.message}`);
        }
        if (batch.length === BATCH) {
            await write(batch);
            batch = [];
        }
    }
    await write(batch);

    // A row that still is what the last copy wrote follows MongoDB; anything else belongs to the service now.
    const untouched = sql`EXISTS (SELECT FROM mongo_copy c WHERE c.table_name = ${name} AND c.id = t.id AND c.hash = md5(t.doc::text))`;
    const copiedBefore = sql`EXISTS (SELECT FROM mongo_copy c WHERE c.table_name = ${name} AND c.id = s.id)`;
    const count = async (query) => (await query)[0].n;

    result.removed = (await tx`
        DELETE FROM ${sql(name)} t WHERE ${untouched} AND NOT EXISTS (SELECT FROM ${sql(staging)} s WHERE s.id = t.id)`).count;
    result.updated = (await tx`
        UPDATE ${sql(name)} t SET doc = s.doc FROM ${sql(staging)} s WHERE s.id = t.id AND t.doc <> s.doc AND ${untouched}`).count;
    result.deletedByService = await count(tx`
        SELECT count(*)::int AS n FROM ${sql(staging)} s WHERE ${copiedBefore} AND NOT EXISTS (SELECT FROM ${sql(name)} t WHERE t.id = s.id)`);
    result.inserted = (await tx`
        INSERT INTO ${sql(name)} (id, doc) SELECT s.id, s.doc FROM ${sql(staging)} s
        WHERE NOT ${copiedBefore} AND NOT EXISTS (SELECT FROM ${sql(name)} t WHERE t.id = s.id) ORDER BY s.n`).count;
    result.changedByService = await count(tx`
        SELECT count(*)::int AS n FROM ${sql(name)} t JOIN ${sql(staging)} s USING (id) WHERE t.doc <> s.doc`);
    result.createdByService = await count(tx`
        SELECT count(*)::int AS n FROM ${sql(name)} t WHERE NOT EXISTS (SELECT FROM ${sql(staging)} s WHERE s.id = t.id)`);
    result.rows = await count(tx`SELECT count(*)::int AS n FROM ${sql(name)}`);
    await tx`
        INSERT INTO mongo_copy (table_name, id, hash) SELECT ${name}, s.id, md5(s.doc::text) FROM ${sql(staging)} s
        JOIN ${sql(name)} t ON t.id = s.id AND t.doc = s.doc
        ON CONFLICT (table_name, id) DO UPDATE SET hash = EXCLUDED.hash`;

    const expected = result.documents - result.deletedByService + result.createdByService;
    if (result.rows !== expected) errors.push(`${expected} rows expected, ${result.rows} found`);

    if (ONE_PER[name]) {
        const columns = ONE_PER[name];
        const twice = await tx`
            SELECT (array_agg(id ORDER BY seq))[1:5] AS ids, count(*)::int AS n FROM ${sql(name)}
            GROUP BY ${sql(columns)} HAVING count(*) > 1`;
        for (const { ids } of twice) for (const id of ids) note(`more than one row with the same ${columns.join(' and ')}; the service uses the oldest`, id);
    }
    // Text that is stored as a number (or a flag as text) is filtered and sorted differently.
    const generated = await tx`
        SELECT column_name AS name, data_type AS type, generation_expression AS expression FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = ${name} AND is_generated = 'ALWAYS' AND data_type <> 'ARRAY'`;
    for (const { name: column, type, expression } of generated) {
        const field = expression.slice(expression.indexOf('(') + 1, expression.lastIndexOf(')'));
        const wrong = type === 'text' ? `${column} LIKE chr(1) || '%'` : `${column} IS NULL AND jsonb_typeof(${field}) <> 'null'`;
        for (const { id } of await tx.unsafe(`SELECT id FROM ${name} WHERE ${wrong} ORDER BY seq`)) note(`\`${column}\` is not ${type === 'text' ? 'text' : `a ${type === 'boolean' ? 'yes/no value' : 'date'}`}`, id);
    }
}

/**
 * @param {import('mongodb').Db} mongo
 * @returns {Promise<{ ok: boolean, collections: Object[], ignored: string[] }>}
 */
async function copyFromMongo(mongo, { dryRun = false } = {}) {
    const collections = [];
    const names = (await mongo.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !n.startsWith('system.'));
    const ours = Object.keys(tables).map((t) => COLLECTION_OF[t] ?? t);
    const empty = () => collections.every((c) => c.documents === 0);
    const used = () => collections.some((c) => c.changedByService || c.createdByService || c.deletedByService);
    const ok = () => !empty() && !used() && collections.every((c) => c.errors.length === 0);
    if (!dryRun) {
        await sql.begin(async (tx) => {
            const [{ free }] = await tx`SELECT pg_try_advisory_xact_lock(hashtextextended('t4a-portal:service', 0)) AS free`;
            if (!free) throw new Error('the service is running on this database.');
            await tx`DROP TABLE IF EXISTS copy_finished`;
        }, { waitMs: 0 });
    }
    try {
        await sql.begin(async (tx) => {
            await withoutTimeLimit(tx);
            await lock(tx, 'mongo-copy');
            await applyMigrations(tx);
            await tx`CREATE TABLE IF NOT EXISTS mongo_copy (table_name text, id text, hash text NOT NULL, PRIMARY KEY (table_name, id))`;
            for (const table of Object.values(tables)) {
                await copyCollection(tx, mongo.collection(COLLECTION_OF[table.name] ?? table.name), table, collections);
            }
            if (dryRun || !ok()) throw new Rollback();
            // The service only starts on a database that has this table.
            await tx`CREATE TABLE copy_finished (finished_at timestamptz NOT NULL DEFAULT now(), documents jsonb NOT NULL)`;
            await tx`INSERT INTO copy_finished (documents) VALUES (${json(Object.fromEntries(collections.map((c) => [c.table, c.documents])))})`;
        }, { waitMs: 0 });
    } catch (error) {
        if (!(error instanceof Rollback)) throw error;
    }
    return { ok: ok(), empty: empty(), used: used(), collections, ignored: names.filter((n) => !ours.includes(n)).sort() };
}

function print({ ok, empty, used, collections, ignored }, dryRun) {
    console.table(Object.fromEntries(collections.map((c) => [c.collection, {
        documents: c.documents, rows: c.rows, new: c.inserted, updated: c.updated, removed: c.removed,
        'changed by the service': c.changedByService, 'created by it': c.createdByService, 'deleted by it': c.deletedByService
    }])));
    for (const { collection, notes } of collections) {
        for (const [text, { count, ids }] of notes) console.log(`note   ${collection}: ${text} (${count}×: ${ids.join(', ')}${count > ids.length ? ', …' : ''})`);
    }
    for (const { collection, errors } of collections) {
        for (const error of errors.slice(0, 20)) console.log(`ERROR  ${collection}: ${error}`);
        if (errors.length > 20) console.log(`ERROR  ${collection}: and ${errors.length - 20} more`);
    }
    if (ignored.length) console.log(`Not copied, they do not belong to this service: ${ignored.join(', ')}`);
    if (empty) console.log('ERROR  The MongoDB database has none of this service\'s data. Check MONGO_URI and MONGO_DB_NAME.');
    if (used) {
        console.log('ERROR  This database is not a plain copy any more: rows were changed, created or deleted in it (see the last three columns).');
        if (!dryRun) console.log('       Copy into a new, empty database.');
    }
    if (ok) console.log(dryRun ? 'Dry run: every document can be copied. Nothing was written.' : 'Every document is in Postgres.');
    else console.log('Nothing was written.');
}

async function main() {
    const args = process.argv.slice(2);
    const dryRun = args.includes('--dry-run');
    const { MONGO_URI, MONGO_DB_NAME, DATABASE_URL } = process.env;
    if (args.some((a) => a !== '--dry-run') || !MONGO_URI || !MONGO_DB_NAME || !DATABASE_URL) {
        console.error('Usage: MONGO_URI=... MONGO_DB_NAME=... DATABASE_URL=... node scripts/mongo-migration/copy.js [--dry-run]');
        return 2;
    }
    const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
    try {
        await client.connect();
        const result = await copyFromMongo(client.db(MONGO_DB_NAME), { dryRun });
        print(result, dryRun);
        return result.ok ? 0 : 1;
    } finally {
        await client.close();
        await close();
    }
}

module.exports = { copyFromMongo, plain, COLLECTION_OF };

if (require.main === module) {
    main().then((code) => { process.exitCode = code; }, (error) => {
        // The driver's error can hold the row; its message and constraint name do not.
        console.error(`Failed, nothing was written: ${error.message}`);
        process.exitCode = 1;
    });
}
