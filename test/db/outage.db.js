/** The database connection is lost, also in the middle of a transaction, more often than the pool has connections. */
require('../support/env');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

process.env.TEST_BACKEND = '';
const backend = require('../support/backend');
const { sql, isConnectionLost, POOL_SIZE } = require('../../src/db');
const { productMap, products, activity } = require('../../src/repositories');

const TIMES = POOL_SIZE * 3;
const STORE = '6b0000000000000000000001';
const sockets = new Set();
let proxy;
let port;

/** Cuts every open connection, as a restart of the database or the network would. */
const cut = () => { for (const s of sockets) s.destroy(); };

/** The database is down: connections are refused until `comeBack`. */
const goAway = () => { proxy.close(); cut(); };
const comeBack = (on = port) => new Promise((resolve) => { proxy.listen(on, '127.0.0.1', () => resolve(proxy.address().port)); });

/** Until its next attempt, at most a second away, the driver refuses every query. */
const nextAttempt = () => new Promise((r) => { setTimeout(r, 1200); });

/** A pool slot that is blocked for good shows as an answer that never comes. */
function inTime(promise, what) {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer: ${what}`)), 10_000); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** Uses every pool slot at once, in transactions and without. */
async function poolWorks() {
    const work = [];
    for (let i = 0; i < POOL_SIZE * 2; i++) {
        work.push(sql`SELECT pg_sleep(0.02)`, sql.begin((tx) => tx`SELECT pg_sleep(0.02)`));
    }
    await inTime(Promise.all(work), 'the pool after the outage');
}

before(async () => {
    await backend.start();
    await sql`SELECT 1`;
    const target = new URL(process.env.DATABASE_URL);
    const [serverPort, host] = [Number(target.port), target.hostname];
    proxy = net.createServer((client) => {
        const server = net.connect(serverPort, host);
        for (const s of [client, server]) {
            sockets.add(s);
            s.on('error', () => {});
            s.on('close', () => { sockets.delete(s); client.destroy(); server.destroy(); });
        }
        client.pipe(server).pipe(client);
    });
    port = await comeBack(0);
    await require('../../src/db').close();
    target.port = String(port);
    process.env.DATABASE_URL = target.href;
});
after(async () => {
    // Closing waits for a blocked connection too; the process ends either way.
    await inTime(backend.stop(), 'closing').catch(() => {});
    proxy.close();
    cut();
});
beforeEach(async () => { await inTime(backend.clear(), 'clear'); });

const lost = {
    'while a statement runs': async (tx) => { setTimeout(cut, 20); await tx`SELECT pg_sleep(5)`; },
    'between two statements': async (tx) => { cut(); await new Promise((r) => { setTimeout(r, 20); }); await tx`SELECT 1`; },
    'by the server': async (tx) => { await tx`SELECT pg_terminate_backend(pg_backend_pid())`; await tx`SELECT 1`; }
};
for (const [when, lose] of Object.entries(lost)) {
    test(`a connection lost inside a transaction ${when} does not block the pool`, { timeout: 120_000 }, async () => {
        for (let i = 0; i < TIMES; i++) {
            await inTime(assert.rejects(sql.begin(async (tx) => {
                await tx`INSERT INTO partner_notes (id, doc) VALUES (${String(i).padStart(24, '0')}, '{}')`;
                await lose(tx);
            }), isConnectionLost), `transaction ${i + 1} of ${TIMES}`);
        }
        await poolWorks();
        const [{ n }] = await sql`SELECT count(*)::int AS n FROM partner_notes`;
        assert.equal(n, 0, 'nothing of a lost transaction is stored');
    });
}

test('writes interrupted by an outage are complete or absent, and work again after it', { timeout: 120_000 }, async () => {
    const rows = (n) => Array.from({ length: 50 }, (_, i) => ({ sku: `S${n}-${i}`, parentCode: `P${n}`, state: 'synced' }));
    for (let i = 0; i < TIMES; i++) {
        const writes = [productMap.upsertMany(STORE, rows(i)), products.upsertByCode([{ code: `C${i}`, product_name: 'x' }])];
        // The writes may be done before the cut; the next step starts once the driver has noticed it.
        const noticed = new Promise((r) => { setTimeout(() => { cut(); setTimeout(r, 20); }, i % 8); });
        await inTime(Promise.allSettled([...writes, noticed]), `write ${i + 1} of ${TIMES}`);
    }
    await poolWorks();
    const stored = await sql`SELECT parent_code, count(*)::int AS n FROM shopify_product_map GROUP BY 1`;
    assert.deepEqual(stored.filter((r) => r.n !== 50), []);
    assert.equal(await inTime(productMap.upsertMany(STORE, rows('after')), 'a write after the outage'), 50);
});

test('a transaction that could not be committed is an error for the caller', { timeout: 60_000 }, async () => {
    await assert.rejects(sql.begin(async (tx) => {
        await tx`INSERT INTO partner_notes (id, doc) VALUES ('a', '{}')`;
        await tx`SELECT 1 / 0`.catch(() => {});
    }));
    assert.equal((await sql`SELECT count(*)::int AS n FROM partner_notes`)[0].n, 0);

    // The connection goes at about the moment of the COMMIT: whoever was told "done" finds the row.
    const done = [];
    for (let i = 0; i < TIMES; i++) {
        const id = String(i).padStart(24, '0');
        const work = sql.begin(async (tx) => {
            await tx`INSERT INTO partner_notes (id, doc) VALUES (${id}, '{}')`;
            setTimeout(cut, i % 3);
        });
        await inTime(work.then(() => done.push(id), (error) => assert.ok(isConnectionLost(error), error.stack)), `commit ${i + 1}`);
        await new Promise((r) => { setTimeout(r, 5); });
    }
    await poolWorks();
    const stored = new Set((await sql`SELECT id FROM partner_notes`).map((r) => r.id));
    assert.deepEqual(done.filter((id) => !stored.has(id)), []);
});

test('reads wait for a database that is away for a moment; writes fail at once and are not repeated', { timeout: 60_000 }, async () => {
    await products.upsertByCode([{ code: 'A', product_name: 'x', active: true }]);
    goAway();
    // Enough failed attempts for the driver to refuse queries until its next one.
    for (let i = 0; i < 4; i++) await inTime(assert.rejects(activity.insert({ ownerSub: 'auth0|x', eventType: 'login' }), isConnectionLost), 'a write during the outage');
    const read = products.listByCodes(['A']);
    const counts = productMap.countByState(STORE);
    setTimeout(() => comeBack(), 700);
    assert.equal((await inTime(read, 'a read during the outage')).length, 1);
    assert.deepEqual([...await inTime(counts, 'a count during the outage')], []);
    assert.equal((await sql`SELECT count(*)::int AS n FROM activity_log`)[0].n, 0);

    goAway();
    await inTime(assert.rejects(products.listByCodes(['A']), isConnectionLost), 'a read that gives up');
    await comeBack();
    await nextAttempt();
    await poolWorks();
});

test('the running service survives the outage', { timeout: 120_000 }, async () => {
    const root = path.join(__dirname, '../..');
    const own = await new Promise((resolve) => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); });
    });
    const service = spawn(process.execPath, ['--require', path.join(root, 'test/support/network-guard.js'), path.join(root, 'index.js')], {
        cwd: process.env.DATA_PATH, env: { ...process.env, PORT: String(own), ALLOW_EMPTY_DATABASE: 'on' }
    });
    let output = '';
    for (const stream of [service.stdout, service.stderr]) stream.on('data', (d) => { output += d; });
    const answer = (url, options) => fetch(`http://127.0.0.1:${own}${url}`, { ...options, signal: AbortSignal.timeout(15_000) }).then((r) => r.status, () => 'none');
    const admin = { headers: { authorization: `Bearer ${process.env.PARTNER_ADMIN_TOKEN}` } };
    const webhook = { method: 'POST', headers: { 'x-api-key': process.env.WEBHOOK_API_KEY, 'content-type': 'application/json' }, body: '{"feedId":"feed_x"}' };
    const all = () => Promise.all([
        answer('/api/product'), answer('/api/product/search?q=a'), answer('/api/export/product/some-code'), answer('/api/admin/partners', admin),
        answer('/api/admin/system/sync', admin), answer('/api/export/webhooks/sync/external', webhook), answer('/api/export/health')
    ]);
    try {
        for (let i = 0; i < 200 && await answer('/api/export/healthz') !== 200; i++) await new Promise((r) => { setTimeout(r, 100); });
        const before = await all();
        assert.equal(before[0], 200, output);
        for (let i = 0; i < TIMES; i++) {
            const requests = all();
            setTimeout(cut, i);
            assert.ok(!(await requests).includes('none'), `a request without an answer in round ${i + 1}\n${output.slice(-2000)}`);
        }
        // A manual catalogue refresh is running, and its outcome cannot be recorded.
        assert.equal(await answer('/api/admin/system/sync/pnv/run', { method: 'POST', ...admin }), 202);
        goAway();
        assert.ok(!(await all()).includes('none'), output.slice(-2000));
        await nextAttempt();
        assert.match(output, /manual catalogue refresh failed/);
        await comeBack();
        await nextAttempt();
        assert.deepEqual(await all(), before);
        assert.equal(service.exitCode, null, output);
    } finally {
        if (!proxy.listening) { await comeBack(); await nextAttempt(); }
        if (service.exitCode === null) { service.kill('SIGTERM'); await once(service, 'exit'); }
    }
});
