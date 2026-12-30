/** The real start command on a new database, a missing one, and one that has no data yet. */
require('../support/env');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.TEST_BACKEND = '';
const backend = require('../support/backend');
const { run, tryStart } = require('../support/service');
const { sql } = require('../../src/db');

const tables = async () => (await sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`).map((r) => r.tablename);

before(() => backend.start());
after(() => backend.stop());
beforeEach(async () => {
    await sql`DROP SCHEMA public CASCADE`;
    await sql`CREATE SCHEMA public`;
});

test('the service starts on a new database when told so, and stops without a database', async () => {
    const service = await tryStart({ ALLOW_EMPTY_DATABASE: 'on' });
    assert.ok(service.healthy, service.output);
    assert.equal(service.exitCode, 0);
    assert.ok((await tables()).includes('schema_migrations'));

    const broken = await tryStart({ ALLOW_EMPTY_DATABASE: 'on', DATABASE_WAIT_MS: '500', DATABASE_URL: 'postgres://postgres:test@127.0.0.1:1/none' });
    assert.equal(broken.healthy, false);
    assert.notEqual(broken.exitCode, 0, 'Docker restarts it only when it stops with an error');
});

const MONGO_URI = 'mongodb://127.0.0.1:1';
for (const [what, env] of Object.entries({
    'nothing set': {}, 'MONGO_URI set': { MONGO_URI }, 'MONGO_URI set and an empty database allowed': { MONGO_URI, ALLOW_EMPTY_DATABASE: 'on' }
})) {
    test(`a database without the data is refused before anything happens: ${what}`, async () => {
        const service = await tryStart(env);
        assert.equal(service.healthy, false);
        assert.equal(service.exitCode, 1);
        assert.match(service.output, /no finished copy of the data/);
        assert.deepEqual(await tables(), [], 'also no tables');
        assert.doesNotMatch(service.output, /scheduler|Server is running/i);
    });
}

test('tables alone are not data', async () => {
    await require('../../src/db').migrate();
    const service = await tryStart();
    assert.deepEqual([service.healthy, service.exitCode], [false, 1], service.output);
});

const EMPTY = { ALLOW_EMPTY_DATABASE: 'on' };
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
const lockHolders = () => sql`
    SELECT a.pid FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE l.locktype = 'advisory' AND l.granted
        AND a.application_name LIKE 't4a-portal %' AND a.datname = current_database()`;

for (const [how, signal] of [['stopped, as in a deploy', 'SIGTERM'], ['killed, as in a crash', 'SIGKILL']]) {
    test(`a second service waits until the first is ${how}`, { timeout: 90_000 }, async (t) => {
        const first = await run(EMPTY);
        assert.ok(await first.healthy(), first.output);
        const [job] = await sql`INSERT INTO shopify_sync_jobs (id, doc) VALUES ('6a0000000000000000000001', '{"status": "running"}') RETURNING id`;
        const second = await run(EMPTY);
        t.after(() => Promise.all([first.stop('SIGKILL'), second.stop('SIGKILL')]));
        assert.equal(await second.healthy(3000), false, 'it does not answer');
        assert.match(second.output, /another instance of the service is running/);
        assert.equal((await sql`SELECT status FROM shopify_sync_jobs WHERE id = ${job.id}`)[0].status, 'running', 'and leaves the work of the first alone');
        await first.stop(signal);
        assert.ok(await second.healthy(10_000), second.output);
        assert.equal((await sql`SELECT status FROM shopify_sync_jobs WHERE id = ${job.id}`)[0].status, 'failed');
    });
}

test('a running service keeps its place when its connections are cut, and stops when another one has it', { timeout: 90_000 }, async (t) => {
    const first = await run(EMPTY);
    assert.ok(await first.healthy(), first.output);
    const second = await run(EMPTY);
    t.after(() => Promise.all([first.stop('SIGKILL'), second.stop('SIGKILL')]));
    for (let i = 0; i < 100 && !/waiting until it stops/.test(second.output); i++) await wait(100);
    for (let i = 0; i < 3; i++) {
        const [{ pid }] = await lockHolders();
        await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`;
        for (let n = 0; n < 50 && (await lockHolders())[0]?.pid === pid; n++) await wait(20);
        await wait(1500);
        assert.equal((await lockHolders()).length, 1);
    }
    // Also when it is slow to notice. The other one is between two attempts then and only sees a new connection.
    for (let i = 0; i < 4; i++) {
        first.kill('SIGSTOP');
        await sql`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`;
        await wait(2000);
        first.kill('SIGCONT');
        await wait(1500);
        assert.equal((await lockHolders()).length, 1);
    }
    assert.ok(await first.healthy(1000), first.output);
    assert.equal(await second.healthy(500), false);
    assert.equal(first.exitCode, null);

    await second.stop('SIGKILL');
    await sql.begin(async (tx) => {
        await tx`SELECT pg_terminate_backend(${(await lockHolders())[0].pid})`;
        await tx`SELECT pg_advisory_xact_lock(hashtextextended('t4a-portal:service', 0))`;
        await first.ended;
    });
    assert.equal(first.exitCode, 1);
    assert.match(first.output, /another instance of the service took over/);
});

test('the running service has stopped before another one that took its place begins', { timeout: 90_000 }, async (t) => {
    const first = await run(EMPTY);
    assert.ok(await first.healthy(), first.output);
    const second = await run(EMPTY);
    t.after(() => Promise.all([first.stop('SIGKILL'), second.stop('SIGKILL')]));
    for (let i = 0; i < 100 && !/waiting until it stops/.test(second.output); i++) await wait(100);
    // Only the lock connection of the first is cut, and it is slow to notice.
    const [{ pid }] = await lockHolders();
    first.kill('SIGSTOP');
    await sql`SELECT pg_terminate_backend(${pid})`;
    for (let i = 0; i < 500; i++) {
        const [holder] = await lockHolders();
        if (holder && holder.pid !== pid) break;
        await wait(10);
    }
    first.kill('SIGCONT');
    let over = false;
    first.ended.then(() => { over = true; });
    for (let i = 0; i < 100 && !over; i++) {
        const answers = await second.healthy(50);
        assert.ok(!answers || over, 'both run at once');
    }
    assert.equal(first.exitCode, 1);
    assert.ok(await second.healthy(15_000), second.output);
});
