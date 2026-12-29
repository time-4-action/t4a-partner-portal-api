/**
 * Every kind of value written and read back on PostgreSQL and on the MongoDB code the service used
 * before, in UTC and in a time zone with summer time. The driver leaves the type of a parameter to the
 * server, so a value must mean the same whatever the zone of the process.
 */
require('../support/env');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

process.env.TEST_BACKEND = '';
const mongoUrl = process.env.TEST_MONGO_URL;
const backend = require('../support/backend');
const { sql } = require('../../src/db');
const tables = require('../../src/db/tables');
const repositories = require('../../src/repositories');

const at = (iso) => new Date(iso);
const VALUES = {
    text: ['', ' ', 'O\'Neill "Pro" \\ 5\\\' $1 ${x} `', '{"a":1}', '[1]', 'null', '12', 'Č š ž Ä 🏄', 'line\nbreak\ttab\r\n', '2026-03-29T02:30:00.000Z', '2026-10-25', '%_\\'],
    numbers: [0, 1, -1, 0.1 + 0.2, 736.8852459016393, 1234.56, 1e21, 1e-7, 2147483648, 9007199254740991, -9007199254740991, 1.7976931348623157e308, 5e-324],
    notFinite: [NaN, Infinity, -Infinity],
    flags: [true, false, null],
    empty: [[], {}, [[]], [{}], [null], { a: null }],
    nested: { list: [[1, [2, 'x']], { deep: { deeper: [null, 'y'] } }], 'key with space': 1, 'quote"\'': 2 }
};
const DATES = [
    '2026-03-29T00:59:59.999Z', '2026-03-29T01:00:00.000Z', '2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z', // the clock changes in Ljubljana
    '2025-12-31T23:30:00.000Z', '1970-01-01T00:00:00.000Z', '1969-07-20T20:17:40.123Z', '2099-12-31T23:59:59.999Z'
].map(at);

let old;
before(async () => {
    await backend.start();
    if (!mongoUrl) return;
    process.env.MONGO_URI = mongoUrl;
    process.env.MONGO_DB_NAME = backend.name;
    old = require('../../scripts/mongo-migration/mongo-repositories');
    await old.database.connect();
    await old.database.prepare();
});
after(async () => {
    if (old) {
        await old.database.collection('products').db.dropDatabase();
        await old.database.close();
    }
    await backend.stop();
});

const withoutId = ({ _id, ...doc }) => doc;

for (const zone of ['UTC', 'Europe/Ljubljana']) {
    test(`values and dates in ${zone}`, async (t) => {
        const before = process.env.TZ;
        process.env.TZ = zone;
        assert.equal(new Date('2026-07-01T00:00:00Z').getHours(), zone === 'UTC' ? 0 : 2, 'the process uses the zone');
        t.after(() => { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; });
        assert.equal((await sql`SHOW timezone`)[0].TimeZone, 'UTC', 'the session does not depend on the server or the process');
        await backend.clear();
        if (old) for (const c of ['products', 'activity_log', 'own_sources']) await old.database.collection(c).deleteMany({});

        const docs = DATES.map((date, i) => ({ code: `V${i}`, ...VALUES, createdAt: date, updatedAt: DATES[(i + 1) % DATES.length] }));
        await tables.products.insertMany(structuredClone(docs));
        assert.deepStrictEqual((await tables.products.find()).map(withoutId), docs);
        if (old) {
            await old.database.collection('products').insertMany(structuredClone(docs));
            const stored = (await old.database.collection('products').find({}).sort({ $natural: 1 }).toArray()).map(withoutId);
            assert.deepStrictEqual((await tables.products.find()).map(withoutId), stored, 'as the old service stored it');
        }

        // The columns made from the document are the same instants, also for the server's own clock.
        await tables.activity_log.insertMany(DATES.map((date, i) => ({ ownerSub: 'auth0|x', eventType: 'login', resourceId: String(i), timestamp: date })));
        const columns = await sql`SELECT happened_at, (extract(epoch FROM happened_at) * 1000)::bigint::text AS ms FROM activity_log ORDER BY seq`;
        assert.deepStrictEqual(columns.map((r) => r.happened_at), DATES);
        assert.deepStrictEqual(columns.map((r) => Number(r.ms)), DATES.map(Number));

        // A Date as a condition: exactly the later ones, to the millisecond.
        for (const date of DATES) {
            const [{ count }] = await sql`SELECT count(*)::int FROM activity_log WHERE happened_at >= ${date}`;
            assert.equal(count, DATES.filter((d) => d >= date).length, date.toISOString());
        }
        const source = { feedId: 'f', status: 'active', schedule: { enabled: true }, nextRunAt: at('2026-10-25T01:30:00.000Z') };
        await tables.own_sources.insert(source);
        const lockedUntil = at('2026-10-25T01:40:00.000Z');
        assert.equal(await repositories.ownSources.claimDue(at('2026-10-25T01:29:59.999Z'), lockedUntil, 'me'), null, 'one millisecond early');
        assert.deepEqual((await repositories.ownSources.claimDue(at('2026-10-25T01:30:00.000Z'), lockedUntil, 'me')).lockedUntil, lockedUntil);
    });
}

test('conditions with quotes, numbers, lists and zero bytes find what they found before', async () => {
    const odd = [...VALUES.text, 12, 1.5, 'a\0b', '\ud800', 'x'.repeat(5000)];
    const docs = odd.map((code, i) => ({ code, n: i, active: true, published: true }));
    await backend.clear();
    await tables.products.insertMany(docs);
    if (old) {
        await old.database.collection('products').deleteMany({});
        await old.database.collection('products').insertMany(structuredClone(docs));
    }
    const places = (rows) => rows.map((r) => odd.findIndex((c) => String(c) === String(r.code) || String(c).replaceAll('\0', '\ufffd').toWellFormed() === r.code)).sort((a, b) => a - b);
    for (const code of [...odd, 'unknown', '12', null]) {
        const found = await repositories.products.listByCodes([code]);
        if (old) assert.deepEqual(places(found), places(await old.products.listByCodes([code])), JSON.stringify(code)?.slice(0, 40));
        else assert.ok(Array.isArray(found));
    }
    const all = await repositories.products.listByCodes(odd);
    assert.equal(all.length, odd.length);
});

test('a value JSON cannot hold is refused and nothing is stored', async () => {
    await backend.clear();
    await assert.rejects(tables.products.insertMany([{ code: 'a' }, { code: 'b', big: 1n }]), /Cannot store a bigint/);
    await assert.rejects(sql.begin(async (tx) => {
        await tables.products.insertMany([{ code: 'a' }], { db: tx });
        await tables.products.insertMany([{ code: 'b', big: 1n }], { db: tx });
    }), /Cannot store a bigint/);
    assert.deepEqual(await tables.products.find(), []);
});

test('of two products with one code in a feed, the same one gets the AI category as before', async () => {
    await backend.clear();
    const docs = ['b', 'a', 'c'].map((externalId) => ({ feedId: 'f', externalId, code: 'SAME', ai_categories: [] }));
    const change = ['f', [{ code: 'SAME', category: { exportId: 's', categoryId: 'c' } }]];
    const changed = (rows) => rows.filter((d) => d.ai_categories.length).map((d) => d.externalId);
    await tables.external_products.insertMany(docs);
    await repositories.externalProducts.replaceAiCategories(...change);
    assert.deepEqual(changed(await tables.external_products.find()), ['a']);
    if (!old) return;
    await old.database.collection('external_products').insertMany(structuredClone(docs));
    await old.externalProducts.replaceAiCategories(...change);
    assert.deepEqual(changed(await old.database.collection('external_products').find({}).toArray()), ['a']);
});
