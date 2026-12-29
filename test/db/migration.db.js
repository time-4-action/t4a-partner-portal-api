/** The one-time copy and the comparison of both databases, run as the commands an operator types. */
require('../support/env');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');

const mongoUrl = process.env.TEST_MONGO_URL;
process.env.TEST_BACKEND = '';
const backend = require('../support/backend');
const { seeds } = require('../support/fixtures');
const db = require('../../src/db');
const { tryStart } = require('../support/service');

const { sql } = db;
const tables = require('../../src/db/tables');

const HEX = /^[0-9a-f]{24}$/;
const KIT = path.join(__dirname, '../../scripts/mongo-migration');
let client;
let mongo;

/** Runs a script like an operator does, with only the documented settings. */
const run = (script, ...args) => new Promise((resolve) => {
    execFile(process.execPath, [path.join(KIT, script), ...args], {
        env: { PATH: process.env.PATH, MONGO_URI: mongoUrl, MONGO_DB_NAME: backend.name, DATABASE_URL: process.env.DATABASE_URL }, maxBuffer: 1e8
    }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, output: stdout + stderr }));
});
const rowCount = async () => (await Promise.all(Object.keys(tables).map(async (t) => (await sql`SELECT count(*)::int AS n FROM ${sql(t)}`)[0].n))).reduce((a, b) => a + b, 0);
const seeded = Object.values(seeds).flat().length;

test('copy and comparison', { skip: mongoUrl ? false : 'needs TEST_MONGO_URL' }, async (t) => {
    const { MongoClient, ObjectId, Binary, Long, Decimal128 } = require('mongodb');
    const fill = async () => {
        await mongo.dropDatabase();
        for (const [collection, docs] of Object.entries(seeds)) {
            const rows = structuredClone(docs).map((d) => ({
                ...d, ...(HEX.test(d._id) ? { _id: new ObjectId(d._id) } : {}), ...(HEX.test(d.connectionId) ? { connectionId: new ObjectId(d.connectionId) } : {})
            }));
            if (rows.length) await mongo.collection(collection).insertMany(rows);
        }
    };
    client = await new MongoClient(mongoUrl).connect();
    mongo = client.db(backend.name);
    await backend.start();
    const reset = async () => {
        await sql`DROP SCHEMA public CASCADE`;
        await sql`CREATE SCHEMA public`;
        await fill();
    };
    try {
        await t.test('a dry run reports everything and writes nothing', async () => {
            await reset();
            const { code, output } = await run('copy.js', '--dry-run');
            assert.equal(code, 0, output);
            assert.match(output, /Dry run: every document can be copied/);
            assert.equal((await sql`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`)[0].n, 0);
        });

        await t.test('the copy brings every document over unchanged', async () => {
            await reset();
            await mongo.collection('someone_elses').insertOne({ a: 1 });
            const [connection] = seeds.shopify_connections;
            await mongo.collection('shopify_connections').updateOne({ _id: new ObjectId(connection._id) }, { $unset: { authMethod: '' } });
            const { code, output } = await run('copy.js');
            assert.equal(code, 0, output);
            assert.match(output, /do not belong to this service: someone_elses/);
            assert.equal(await rowCount(), seeded);
            const plain = (v) => JSON.parse(JSON.stringify(v));
            for (const [collection, docs] of Object.entries(seeds)) {
                const stored = await mongo.collection(collection).find({}).sort({ $natural: 1 }).toArray();
                assert.equal(stored.length, docs.length);
                assert.deepEqual(plain(await backend.dump(collection)), plain(stored), collection);
            }
            // No method means the portal's own app; any other value would point to another one.
            assert.equal('authMethod' in (await backend.dump('shopify_connections')).find((c) => c._id === connection._id), false);
            // Tokens are copied as they are, and neither they nor any other value is printed.
            const secrets = seeds.shopify_connections.map((c) => c.accessTokenEnc).filter(Boolean);
            assert.ok(secrets.length);
            for (const secret of secrets) assert.ok(!output.includes(secret));
        });

        await t.test('unusual documents are copied and listed by id', async () => {
            await reset();
            const ids = Array.from({ length: 6 }, () => new ObjectId());
            await mongo.collection('products').insertMany([
                { _id: ids[0], product_name: 'no code' }, { _id: ids[1], code: 'long', stock_amount: Long.fromString('5'), price: Decimal128.fromString('1.25') },
                { _id: ids[2], code: 'zero\u0000byte' }, { _id: ids[3], code: 'date', somewhere: new Date(5) }, { _id: ids[4], code: 7, active: 'yes' }, { _id: ids[5], code: 'long' }
            ]);
            const job = await mongo.collection('shopify_sync_jobs').insertOne({ connectionId: ids[0], status: 'done', startedAt: 'yesterday' });
            const { code, output } = await run('copy.js');
            assert.equal(code, 0, output);
            for (const [text, id] of [
                [/no `code`/, ids[0]], [/`price` is a Decimal128/, ids[1]], [/`code` holds characters/, ids[2]], [/`somewhere` is a date that the service will read as text/, ids[3]],
                [/`code` is not text/, ids[4]], [/`active` is not a yes\/no value/, ids[4]], [/`started_at` is not a date/, job.insertedId], [/more than one row with the same code/, ids[5]]
            ]) {
                const line = output.split('\n').find((l) => l.startsWith('note') && text.test(l));
                assert.ok(line?.includes(String(id)), `${text}\n${output}`);
            }
            const [long] = await sql`SELECT doc FROM products WHERE id = ${String(ids[1])}`;
            assert.deepEqual(long.doc, { code: 'long', stock_amount: 5, price: 1.25 });
        });

        await t.test('a document that cannot be copied stops everything', async () => {
            await reset();
            const { insertedId } = await mongo.collection('products').insertOne({ code: 'x', file: new Binary(Buffer.from('a')) });
            const { code, output } = await run('copy.js');
            assert.equal(code, 1);
            assert.match(output, new RegExp(`ERROR  products: ${insertedId}: \`file\` is a Binary`));
            assert.match(output, /Nothing was written/);
            assert.equal((await sql`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`)[0].n, 0);
        });

        await t.test('a second run follows MongoDB and keeps what the service did', async () => {
            await reset();
            assert.equal((await run('copy.js')).code, 0);
            const again = await run('copy.js');
            assert.equal(again.code, 0, again.output);
            assert.equal(await rowCount(), seeded);

            const [kept, changed, gone, removed] = seeds.products;
            await mongo.collection('products').updateMany({ _id: { $in: [new ObjectId(kept._id), new ObjectId(changed._id)] } }, { $set: { product_name: 'from MongoDB' } });
            await mongo.collection('products').deleteOne({ _id: new ObjectId(removed._id) });
            await mongo.collection('products').insertOne({ code: 'later' });
            await tables.products.updateById(kept._id, { product_name: 'from the service' });
            await tables.products.remove(sql`id = ${gone._id}`);
            const made = await tables.products.insert({ code: 'made by the service' });

            const third = await run('copy.js');
            assert.equal(third.code, 0, third.output);
            assert.equal((await tables.products.findById(kept._id)).product_name, 'from the service');
            assert.equal((await tables.products.findById(changed._id)).product_name, 'from MongoDB');
            assert.equal(await tables.products.findById(gone._id), null);
            assert.equal(await tables.products.findById(removed._id), null);
            assert.ok(await tables.products.findById(made._id));
            assert.ok(await tables.products.findOne(sql`code = 'later'`));
        });

        await t.test('an empty source is a mistake, not a copy', async () => {
            await reset();
            await mongo.dropDatabase();
            const { code, output } = await run('copy.js');
            assert.equal(code, 1);
            assert.match(output, /none of this service's data/);
            assert.equal((await sql`SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'`)[0].n, 0);
        });

        await t.test('the service starts after a finished copy and after nothing else', async () => {
            const starts = async () => {
                const service = await tryStart({ MONGO_URI: mongoUrl, MONGO_DB_NAME: backend.name });
                if (!service.healthy) assert.match(service.output, /no finished copy of the data/);
                return service.healthy;
            };
            await reset();
            assert.equal((await run('copy.js', '--dry-run')).code, 0);
            assert.equal(await starts(), false, 'a dry run');

            // The copy is killed at its last table, when all the others are written.
            await db.migrate();
            const last = Object.keys(tables).at(-1);
            await sql.begin(async (tx) => {
                await tx`LOCK TABLE ${tx(last)} IN ACCESS EXCLUSIVE MODE`;
                const copy = spawn(process.execPath, [path.join(KIT, 'copy.js')], { env: { MONGO_URI: mongoUrl, MONGO_DB_NAME: backend.name, DATABASE_URL: process.env.DATABASE_URL } });
                const ended = once(copy, 'exit');
                for (;;) {
                    const [{ waiting }] = await sql`
                        SELECT EXISTS (SELECT FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE NOT l.granted AND c.relname = ${last}
                            AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS waiting`;
                    if (waiting) break;
                    assert.equal(copy.exitCode, null, 'the copy waits for the table');
                    await new Promise((r) => { setTimeout(r, 20); });
                }
                copy.kill('SIGKILL');
                await ended;
            });
            assert.equal(await starts(), false, 'a copy that was cut off');
            assert.equal(await rowCount(), 0);

            assert.equal((await run('copy.js')).code, 0);
            const [{ documents }] = await sql`SELECT documents FROM copy_finished`;
            assert.equal(Object.values(documents).reduce((a, b) => a + b, 0), seeded);
            assert.equal(await starts(), true, 'the finished copy');
        });

        await t.test('the copy loads nothing that could send something', async () => {
            const loaded = await new Promise((resolve, reject) => {
                execFile(process.execPath, ['-e', `require(${JSON.stringify(path.join(KIT, 'copy.js'))}); console.log(Object.keys(require.cache).join('\\n'))`], (error, out) => (error ? reject(error) : resolve(out.split('\n'))));
            });
            assert.ok(loaded.some((f) => f.endsWith('src/db/tables.js')));
            assert.deepEqual(loaded.filter((f) => /src\/(services|controllers|middleware|app|repositories)|node_modules\/(axios|@anthropic-ai|express|posthog-node)\//.test(f)), []);
        });

        await t.test('the comparison finds the exports equal, and a changed price', async () => {
            await reset();
            assert.equal((await run('copy.js')).code, 0);
            const before = await backend.dump('shopify_connections');
            const equal = await run('compare.js');
            assert.equal(equal.code, 0, equal.output);
            for (const kind of [/export \w+ CSV/, /export \w+ JSON/, /export \w+ XML/, /Recharge XML/, /source 1 push/]) assert.match(equal.output, kind);
            assert.deepEqual(await backend.dump('shopify_connections'), before);

            await sql`UPDATE products SET doc = jsonb_set(doc, '{child_products,0,pricelist,0,price}', '999.5') WHERE doc #> '{child_products,0,pricelist,0,price}' IS NOT NULL`;
            const different = await run('compare.js');
            assert.equal(different.code, 1);
            assert.match(different.output, /DIFFERENT {2}export \w+ CSV/);
            assert.match(different.output, /DIFFERENT {2}store \w+ source 1 push/);
        });
    } finally {
        await mongo.dropDatabase();
        await client.close();
        await backend.stop();
    }
});
