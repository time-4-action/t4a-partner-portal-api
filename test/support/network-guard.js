/**
 * Hard stop for outbound traffic in tests. Preloaded (`--require`) by every npm test script.
 *
 * This service can push to live Shopify stores, uninstall itself from one, call PNV, MetaKocka and
 * Anthropic, and POST to caller-supplied webhook URLs. Every TCP/TLS connection in Node (http, https,
 * fetch, axios, database drivers) goes through `net.Socket#connect`, so refusing anything that is not
 * loopback here means a missed fake fails the test instead of reaching somebody.
 */
const net = require('node:net');

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i;
const blocked = [];

function target(args) {
    let first = args[0];
    if (Array.isArray(first)) first = first[0]; // net.connect() passes its normalised args as one array
    if (first && typeof first === 'object') return first.path ? { path: first.path } : { host: first.host || 'localhost', port: first.port };
    if (typeof first === 'string' && !/^\d+$/.test(first)) return { path: first };
    return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: first };
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
    const { host, port, path } = target(args);
    if (path === undefined && !LOOPBACK.test(String(host))) {
        blocked.push(`${host}:${port}`);
        const error = Object.assign(new Error(`Blocked by the test network guard: ${host}:${port}`), { code: 'ENETGUARD' });
        process.nextTick(() => this.destroy(error));
        return this;
    }
    return originalConnect.apply(this, args);
};

module.exports = { blocked };
