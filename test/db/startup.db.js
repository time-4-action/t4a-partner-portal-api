/** The real start command on a new database, a missing one, and one that has no data yet. */
require('../support/env');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.TEST_BACKEND = '';
const backend = require('../support/backend');
const { tryStart } = require('../support/service');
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

    const broken = await tryStart({ ALLOW_EMPTY_DATABASE: 'on', DATABASE_URL: 'postgres://postgres:test@127.0.0.1:1/none' });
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
