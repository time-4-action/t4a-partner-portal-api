/** Several processes, each with its own connections, doing the same work at the same moment. */
require('../support/env');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { fork } = require('node:child_process');
const { once } = require('node:events');

process.env.TEST_BACKEND = '';
const backend = require('../support/backend');
const repositories = require('../../src/repositories');
const { sql } = require('../../src/db');

const PROCESSES = 4;

/** Starts the processes, lets them all go at once and returns what each one answered. */
async function together(task, optionsFor) {
    const workers = Array.from({ length: PROCESSES }, () => fork(path.join(__dirname, '../support/worker.js'), { execArgv: [], silent: true }));
    await Promise.all(workers.map((w) => once(w, 'message')));
    const answers = workers.map((w) => once(w, 'message'));
    workers.forEach((w, i) => w.send({ task, options: optionsFor(`p${i}`) }));
    const results = (await Promise.all(answers)).map(([m]) => m);
    assert.deepEqual(results.filter((r) => r.error), []);
    return results.map((r) => r.result);
}
const calls = async (repository, method, args, times = 10) => (await together('calls', () => ({ repository, method, args, times }))).flat();

before(() => backend.start());
after(() => backend.stop());
beforeEach(() => backend.clear());

test('processes starting together apply every migration once', async () => {
    await sql`DROP SCHEMA public CASCADE`;
    await sql`CREATE SCHEMA public`;
    await together('migrate', () => ({}));
    const rows = await sql`SELECT version FROM schema_migrations`;
    assert.equal(rows.length, require('../../src/db/migrations').MIGRATIONS.length);
});

test('a due slot and a manual run go to one caller', async () => {
    const now = new Date();
    const until = { date: now.getTime() + 60_000 };
    await repositories.schedulerState.save('job', { nextRunAt: new Date(now - 1000), lockedUntil: null, runningBy: null });
    const due = await calls('schedulerState', 'claimDue', ['job', { date: now.getTime() }, until, 'x']);
    assert.equal(due.filter(Boolean).length, 1);
    await repositories.schedulerState.releaseLock('job');
    const manual = await calls('schedulerState', 'claimNow', ['job', { date: now.getTime() }, until, 'x']);
    assert.equal(manual.filter(Boolean).length, 1);
});

test('an expired lock is taken over by one caller', async () => {
    const now = Date.now();
    await repositories.schedulerState.save('job', { nextRunAt: new Date(now - 9000), lockedUntil: new Date(now - 1), runningBy: 'crashed' });
    const claims = await calls('schedulerState', 'claimDue', ['job', { date: now }, { date: now + 60_000 }, 'x']);
    assert.equal(claims.filter(Boolean).length, 1);
});

test('every due feed is imported by one process', async () => {
    const now = Date.now();
    const feeds = Array.from({ length: 40 }, (_, i) => `f${i}`);
    await backend.seed('own_sources', feeds.map((feedId, i) => ({ feedId, ownerSub: 'a', status: 'active', schedule: { enabled: true }, nextRunAt: new Date(now - 1000 * (i % 7)), lockedUntil: null })));
    const claimed = await together('claimFeeds', (name) => ({ now, until: now + 60_000, name }));
    assert.deepEqual(claimed.flat().sort(), [...feeds].sort());
});

test('the product map keeps one row per SKU and every change', async () => {
    const skus = Array.from({ length: 1200 }, (_, i) => `sku${i}`);
    const connectionId = '6b0000000000000000000001';
    await together('productMap', (name) => ({ connectionId, skus, name }));
    const rows = await repositories.productMap.list(connectionId);
    assert.equal(rows.length, skus.length);
    assert.equal(new Set(rows.map((r) => r.sku)).size, skus.length);
    assert.ok(rows.every((r) => r.p0 && r.p1 && r.p2 && r.p3));
});

test('catalogue refresh and categorisation at once lose nothing and never block each other', async () => {
    const codes = Array.from({ length: 1200 }, (_, i) => `code${i}`);
    await backend.seed('products', codes.map((code) => ({ code, active: true, ai_categories: [{ exportId: 'old' }] })));
    await together('catalogue', (name) => ({ codes, name }));
    const products = await repositories.products.listAll();
    assert.equal(products.length, codes.length);
    assert.ok(products.every((p) => p.active === true && p.ai_categories.map((c) => c.exportId).sort().join() === 'p0,p1,p2,p3'));
});

test('requests at the same moment count as one login', async () => {
    const logins = await calls('activity', 'touch', ['auth0|a', 'a@example.com', 1_800_000]);
    assert.equal(logins.filter(Boolean).length, 1);
    assert.equal((await repositories.activity.findPartner('auth0|a')).loginCount, 1);
});

test('a shop has one unclaimed row, and lists keep every added entry', async () => {
    await calls('connections', 'savePending', ['one.example.com', { status: 'pending' }, { config: {} }]);
    const [connection, ...more] = await repositories.connections.listByShop('one.example.com');
    assert.equal(more.length, 0);
    await calls('connections', 'addApiKey', [connection._id, { keyId: 'k' }]);
    assert.equal((await repositories.connections.findById(connection._id)).apiKeys.length, 40);

    const config = await repositories.exportConfigs.insert({ name: 'x', accessList: [] });
    const outcomes = await calls('exportConfigs', 'addAccess', [config._id, { email: 'a@example.com', sub: null }]);
    assert.equal(outcomes.filter((o) => o === 'added').length, 1);
    assert.equal((await repositories.exportConfigs.findById(config._id)).accessList.length, 1);
});

test('the run progress of one key stays one row', async () => {
    await calls('aiRuns', 'setProgress', ['set1', { status: 'running' }]);
    assert.equal((await sql`SELECT count(*)::int AS n FROM ai_categorization_runs`)[0].n, 1);
});

const SHOP = 'one.example.com';
const PENDING = { shopDomain: SHOP, ownerSub: null, status: 'pending', claimTokenHash: 'h', authMethod: 'custom_oauth', appClientId: 'app', appClientSecretEnc: 'enc-secret', accessTokenEnc: 'enc-token', config: {} };
const uninstalled = (ownerSub) => ({ shopDomain: SHOP, ownerSub, status: 'uninstalled', accessTokenEnc: null, config: { titlePrefix: ownerSub } });
/** Runs `takeShop` in every process on a fresh shop, several rounds, and hands each outcome to `check`. */
async function takeShop(options, docs, check, rounds = 5) {
    for (let i = 0; i < rounds; i++) {
        await backend.clear();
        await backend.seed('shopify_connections', docs);
        const answers = (await together('takeShop', (name) => ({ shopDomain: SHOP, claimTokenHash: 'h', name, ...options }))).flat();
        check(answers, await repositories.connections.listByShop(SHOP));
    }
}

test('of many accounts claiming a store at once exactly one gets it', { timeout: 120_000 }, async () => {
    // One of them had the store before, so its claim goes onto the row it already has.
    await takeShop({ ways: Array(6).fill('claim') }, [PENDING, uninstalled('p0-0')], (answers, rows) => {
        const won = answers.filter((a) => a.ok);
        assert.equal(won.length, 1);
        assert.deepEqual([...new Set(answers.filter((a) => !a.ok).map((a) => a.code))], ['STORE_IN_USE']);
        const [active, ...more] = rows.filter((r) => r.status === 'active');
        assert.equal(more.length, 0);
        assert.deepEqual([active.ownerSub, active.authMethod, active.appClientId, active.appClientSecretEnc, active.accessTokenEnc], [won[0].ownerSub, 'custom_oauth', 'app', 'enc-secret', 'enc-token']);
        assert.equal(rows.filter((r) => r.status === 'pending').length, 0);
    });
});

test('a store linked in several ways at once ends up with one account', { timeout: 120_000 }, async () => {
    await takeShop({ ways: ['claim', 'token', 'oauth', 'ownApp', 'claim'] }, [PENDING], (answers, rows) => {
        const won = answers.filter((a) => a.ok);
        assert.equal(won.length, 1, JSON.stringify(won));
        assert.deepEqual(rows.filter((r) => r.status === 'active').map((r) => r.ownerSub), [won[0].ownerSub]);
        for (const a of answers.filter((x) => !x.ok)) assert.ok(['NOT_FOUND', 'STORE_IN_USE'].includes(a.code), JSON.stringify(a));
    });
});

test('one account claiming twice at once is told yes every time and has one row', { timeout: 120_000 }, async () => {
    await takeShop({ ways: Array(6).fill('claim'), one: 'ana' }, [PENDING], (answers, rows) => {
        assert.ok(answers.every((a) => a.ok), JSON.stringify(answers));
        assert.deepEqual(rows.map((r) => [r.ownerSub, r.status]), [['ana', 'active']]);
    });
});

test('a claim and a decline at once never remove a store that somebody was given', { timeout: 120_000 }, async () => {
    await takeShop({ ways: ['claim', 'drop', 'drop'] }, [PENDING], (answers, rows) => {
        const won = answers.filter((a) => a.ok);
        assert.deepEqual(rows.map((r) => [r.ownerSub, r.status]), won.map((a) => [a.ownerSub, 'active']));
    });
});

test('a claim that fails halfway keeps the unclaimed store and its access', async () => {
    const { claimPendingConnection } = require('../../src/services/shopify/shopifyConnection.service');
    const claim = (ownerSub) => claimPendingConnection({ shopDomain: SHOP, claimTokenHash: 'h', ownerSub });
    for (const docs of [[PENDING], [PENDING, uninstalled('ana')]]) {
        await backend.clear();
        await backend.seed('shopify_connections', docs);
        const before = await repositories.connections.listByShop(SHOP);
        await sql`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`;
        await sql`CREATE TRIGGER refuse BEFORE UPDATE ON shopify_connections FOR EACH ROW EXECUTE FUNCTION refuse()`;
        try {
            await assert.rejects(claim('ana'), /refused by the test/);
        } finally {
            await sql`DROP FUNCTION refuse CASCADE`;
        }
        assert.deepEqual(await repositories.connections.listByShop(SHOP), before);
        assert.equal((await claim('ana')).status, 'active');
    }
});
