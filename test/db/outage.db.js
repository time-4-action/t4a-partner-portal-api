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
const { startProxy } = require('../support/proxy');
const db = require('../../src/db');
const { productMap, products, activity } = require('../../src/repositories');

const { sql, isConnectionLost, POOL_SIZE } = db;
const TIMES = POOL_SIZE * 3;
const STORE = '6b0000000000000000000001';
let proxy;

/** Runs with another time to wait for the database. */
async function waiting(ms, run) {
    process.env.DATABASE_WAIT_MS = String(ms);
    try { return await run(); } finally { delete process.env.DATABASE_WAIT_MS; }
}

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
    await db.close();
    proxy = await startProxy();
});
after(async () => {
    // Closing waits for a blocked connection too; the process ends either way.
    await inTime(backend.stop(), 'closing').catch(() => {});
    proxy.close();
});
beforeEach(async () => { await inTime(backend.clear(), 'clear'); });

const lost = {
    'while a statement runs': async (tx) => { setTimeout(proxy.cut, 20); await tx`SELECT pg_sleep(5)`; },
    'between two statements': async (tx) => { proxy.cut(); await new Promise((r) => { setTimeout(r, 20); }); await tx`SELECT 1`; },
    'by the server': async (tx) => { await tx`SELECT pg_terminate_backend(pg_backend_pid())`; await tx`SELECT 1`; }
};
for (const [when, lose] of Object.entries(lost)) {
    test(`a connection lost inside a transaction ${when} does not block the pool`, { timeout: 120_000 }, async () => {
        for (let i = 0; i < TIMES; i++) {
            await inTime(assert.rejects(sql.begin(async (tx) => {
                await tx`INSERT INTO partner_notes (id, doc) VALUES (${String(i).padStart(24, '0')}, '{}')`;
                await lose(tx);
            }, { waitMs: 0 }), isConnectionLost), `transaction ${i + 1} of ${TIMES}`);
        }
        await poolWorks();
        const [{ n }] = await sql`SELECT count(*)::int AS n FROM partner_notes`;
        assert.equal(n, 0, 'nothing of a lost transaction is stored');
    });
}

test('writes interrupted by an outage are complete', { timeout: 120_000 }, async () => {
    const rows = (n) => Array.from({ length: 50 }, (_, i) => ({ sku: `S${n}-${i}`, parentCode: `P${n}`, state: 'synced' }));
    for (let i = 0; i < TIMES; i++) {
        const writes = [productMap.upsertMany(STORE, rows(i)), products.upsertByCode([{ code: `C${i}`, product_name: 'x' }])];
        // The writes may be done before the cut; the next step starts once the driver has noticed it.
        const noticed = new Promise((r) => { setTimeout(() => { proxy.cut(); setTimeout(r, 20); }, i % 8); });
        await inTime(Promise.all([...writes, noticed]), `write ${i + 1} of ${TIMES}`);
    }
    await poolWorks();
    const stored = await sql`SELECT parent_code, count(*)::int AS n FROM shopify_product_map GROUP BY 1`;
    assert.deepEqual([stored.length, stored.filter((r) => r.n !== 50)], [TIMES, []], 'no write failed');
    assert.equal(await inTime(productMap.upsertMany(STORE, rows('after')), 'a write after the outage'), 50);
});

test('a transaction that could not be committed is an error for the caller', async () => {
    await assert.rejects(sql.begin(async (tx) => {
        await tx`INSERT INTO partner_notes (id, doc) VALUES ('a', '{}')`;
        await tx`SELECT 1 / 0`.catch(() => {});
    }));
    assert.equal((await sql`SELECT count(*)::int AS n FROM partner_notes`)[0].n, 0);
});

const count = async () => (await activity.findPartner('auth0|x'))?.loginCount ?? 0;
for (const [what, lose] of Object.entries({
    'the answer to its COMMIT is lost': () => proxy.loseNextCommit(),
    'its COMMIT is lost and the database goes on waiting for it': () => proxy.holdBackNextCommit(),
    'the connection goes at about the moment of the COMMIT': (i) => setTimeout(proxy.cut, i % 5)
})) {
    test(`a write is stored exactly once when ${what}`, { timeout: 120_000 }, async () => {
        // Every call adds one login, so a write that is done twice or not at all shows.
        for (let i = 1; i <= TIMES; i++) {
            lose(i);
            assert.equal(await inTime(activity.touch('auth0|x', 'x@example.com', -60_000), `write ${i}`), true);
            await new Promise((r) => { setTimeout(r, 5); });
            assert.equal(await count(), i);
        }
        await poolWorks();
    });
}

test('reads and writes wait for a database that is away, and fail when it stays away', { timeout: 60_000 }, async () => {
    await products.upsertByCode([{ code: 'A', product_name: 'x', active: true }]);
    proxy.goAway();
    const work = [products.listByCodes(['A']), productMap.countByState(STORE), productMap.upsertMany(STORE, [{ sku: 'S', parentCode: 'P' }])];
    setTimeout(proxy.comeBack, 2500);
    const [read, counted, written] = await inTime(Promise.all(work), 'work during the outage');
    assert.deepEqual([read.length, [...counted].length <= 1, written], [1, true, 1]);

    proxy.goAway();
    await waiting(300, async () => {
        for (const run of [() => products.listByCodes(['A']), () => activity.insert({ ownerSub: 'auth0|x', eventType: 'login' })]) {
            const started = Date.now();
            await inTime(assert.rejects(run(), isConnectionLost), 'work that gives up');
            assert.ok(Date.now() - started < 2000);
        }
        // What must not get lost waits longer.
        const kept = db.keepTrying(() => productMap.upsertMany(STORE, [{ sku: 'T', parentCode: 'P' }]));
        setTimeout(proxy.comeBack, 2000);
        assert.equal(await inTime(kept, 'work that is kept'), 1);
    });
    assert.equal((await sql`SELECT count(*)::int AS n FROM activity_log`)[0].n, 0);
    await poolWorks();
});

test('the database is waited for however it is missing', { timeout: 120_000 }, async () => {
    // A stopped container has no name or no address any more, a paused host does not answer.
    const { connect } = net.Socket.prototype;
    for (const code of ['EAI_AGAIN', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED', 'CONNECT_TIMEOUT']) {
        await db.close();
        let refused = 0;
        net.Socket.prototype.connect = function failing(...args) {
            if (refused >= 3) return connect.apply(this, args);
            refused += 1;
            process.nextTick(() => this.destroy(Object.assign(new Error(`connect ${code}`), { code })));
            return this;
        };
        try {
            assert.equal(await inTime(productMap.upsertMany(STORE, [{ sku: code, parentCode: 'P' }]), code), 1);
            assert.ok(refused >= 3, `${code}: ${refused}`);
        } finally { net.Socket.prototype.connect = connect; }
        assert.ok(db.isDatabaseFailure(Object.assign(new Error('x'), { code })));
    }
    assert.equal((await productMap.list(STORE)).length, 7);
    assert.equal(db.isDatabaseFailure(new Error('x')), false);
});

test('the running service survives the outage', { timeout: 120_000 }, async () => {
    const root = path.join(__dirname, '../..');
    const own = await new Promise((resolve) => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); });
    });
    const service = spawn(process.execPath, ['--require', path.join(root, 'test/support/network-guard.js'), path.join(root, 'index.js')], {
        cwd: process.env.DATA_PATH, env: { ...process.env, PORT: String(own), ALLOW_EMPTY_DATABASE: 'on', DATABASE_WAIT_MS: '1000' }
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
            setTimeout(proxy.cut, i);
            assert.ok(!(await requests).includes('none'), `a request without an answer in round ${i + 1}\n${output.slice(-2000)}`);
        }
        // A manual catalogue refresh is running, and its outcome cannot be recorded.
        assert.equal(await answer('/api/admin/system/sync/pnv/run', { method: 'POST', ...admin }), 202);
        proxy.goAway();
        assert.ok(!(await all()).includes('none'), output.slice(-2000));
        await nextAttempt();
        assert.match(output, /manual catalogue refresh failed/);
        await proxy.comeBack();
        await nextAttempt();
        assert.deepEqual(await all(), before);
        assert.equal(service.exitCode, null, output);
        // The refresh is over, so its slot is free for the next one.
        const running = async () => (await (await fetch(`http://127.0.0.1:${own}/api/admin/system/sync`, admin)).json()).pnv?.isRunning;
        for (let i = 0; i < 80 && await running(); i++) await new Promise((r) => { setTimeout(r, 100); });
        assert.equal(await running(), false);
    } finally {
        await proxy.comeBack();
        if (service.exitCode === null) { service.kill('SIGTERM'); await once(service, 'exit'); }
    }
});
