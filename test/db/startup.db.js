/** The real start command on an empty database, with every scheduler off and no network but loopback. */
const { DATA_PATH } = require('../support/env') && process.env;
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

process.env.TEST_BACKEND = '';
const backend = require('../support/backend');
const { sql } = require('../../src/db');
const root = path.join(__dirname, '../..');

const freePort = () => new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});
function start(env) {
    const child = spawn(process.execPath, ['--require', path.join(root, 'test/support/network-guard.js'), path.join(root, 'index.js')], {
        cwd: DATA_PATH, env: { ...process.env, EXTERNAL_SCHEDULER: 'off', PRODUCTS_DOWNLOAD_SCHEDULE: 'off', ...env }
    });
    child.output = '';
    child.stdout.on('data', (d) => { child.output += d; });
    child.stderr.on('data', (d) => { child.output += d; });
    return child;
}

test('the service starts on an empty database and stops without one', async () => {
    await backend.start();
    await sql`DROP SCHEMA public CASCADE`;
    await sql`CREATE SCHEMA public`;
    const port = await freePort();
    const service = start({ PORT: String(port) });
    try {
        let healthy = false;
        for (let i = 0; i < 300 && !healthy && service.exitCode === null; i++) {
            await new Promise((r) => { setTimeout(r, 100); });
            healthy = await fetch(`http://127.0.0.1:${port}/api/export/healthz`).then((r) => r.ok, () => false);
        }
        assert.ok(healthy, service.output);
        const [{ n }] = await sql`SELECT count(*)::int AS n FROM schema_migrations`;
        assert.ok(n > 0);
        service.kill('SIGTERM');
        await once(service, 'exit');
        assert.equal(service.exitCode, 0);

        const broken = start({ PORT: String(port), DATABASE_URL: 'postgres://postgres:test@127.0.0.1:1/none' });
        await once(broken, 'exit');
        assert.notEqual(broken.exitCode, 0, 'Docker restarts it only when it stops with an error');
    } finally {
        service.kill('SIGKILL');
        await backend.stop();
    }
});
