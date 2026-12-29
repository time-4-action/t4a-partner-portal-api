/**
 * Hard stop for outbound traffic in tests. Preloaded (`--require`) by every npm test script.
 *
 * This service can push to live Shopify stores, uninstall itself from one, call PNV, MetaKocka and
 * Anthropic, and POST to caller-supplied webhook URLs. Every TCP/TLS connection in Node (http, https,
 * fetch, axios, database drivers) goes through `net.Socket#connect`, so refusing anything that is not
 * loopback here means a missed fake fails the test instead of reaching somebody. Names are never
 * looked up either; a test that brings its own `dns.lookup` still only gets to this machine.
 */
const net = require('node:net');
const dns = require('node:dns');

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i;
const blocked = [];

function target(args) {
    let first = args[0];
    if (Array.isArray(first)) first = first[0]; // net.connect() passes its normalised args as one array
    if (first && typeof first === 'object') return first.path ? { path: first.path } : { host: first.host || 'localhost', port: first.port };
    if (typeof first === 'string' && !/^\d+$/.test(first)) return { path: first };
    return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: first };
}

const refusal = (where) => {
    blocked.push(where);
    return Object.assign(new Error(`Blocked by the test network guard: ${where}`), { code: 'ENETGUARD' });
};

const originalLookup = dns.lookup;
dns.lookup = function guardedLookup(host, ...rest) {
    if (LOOPBACK.test(String(host))) return originalLookup.call(dns, host, ...rest);
    process.nextTick(() => rest.at(-1)(refusal(host)));
};

/** A lookup of the caller's own may name any host, as long as it leads to this machine. */
const loopbackOnly = (lookup) => (host, options, callback) => lookup(host, options, (error, found, family) => {
    const bad = error ? null : [].concat(found).map((a) => a.address ?? a).find((a) => !LOOPBACK.test(a));
    return bad ? callback(refusal(`${host} (${bad})`)) : callback(error, found, family);
});

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
    const { host, port, path } = target(args);
    if (path === undefined && !LOOPBACK.test(String(host))) {
        const options = Array.isArray(args[0]) ? args[0][0] : args[0];
        if (typeof options?.lookup === 'function' && !net.isIP(host)) {
            // Changed in place: Node passes the options on with a hidden mark that a copy would lose.
            options.lookup = loopbackOnly(options.lookup);
            return originalConnect.apply(this, args);
        }
        const error = refusal(`${host}:${port}`);
        process.nextTick(() => this.destroy(error));
        return this;
    }
    return originalConnect.apply(this, args);
};

module.exports = { blocked };
