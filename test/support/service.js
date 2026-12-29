/** Runs the real start command, with the schedulers off and no network but loopback. */
const { DATA_PATH } = require('./env') && process.env;
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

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

/** Starts the service and answers whether it became healthy; it is stopped again. */
async function tryStart(env = {}) {
    const port = await freePort();
    const service = start({ PORT: String(port), ...env });
    const ended = once(service, 'exit');
    let healthy = false;
    for (let i = 0; i < 300 && !healthy && service.exitCode === null; i++) {
        await new Promise((r) => { setTimeout(r, 100); });
        healthy = await fetch(`http://127.0.0.1:${port}/api/export/healthz`).then((r) => r.ok, () => false);
    }
    service.kill('SIGTERM');
    await ended;
    return { healthy, exitCode: service.exitCode, output: service.output };
}

module.exports = { tryStart };
