const axios = require('axios');
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');

/**
 * Requests to addresses that somebody typed in: feed URLs and callback URLs. They may only reach
 * public hosts. The check sits in the DNS lookup of the connection itself, so what is checked is
 * what is connected to, also after a redirect. A literal IP address skips the lookup and is checked
 * from the URL instead.
 *
 * `OUTBOUND_PRIVATE_HOSTS` (comma-separated host names) lists private hosts that are allowed, for
 * local development and for a service on the same server.
 */

const privateV4 = new net.BlockList();
for (const [address, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
    ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) privateV4.addSubnet(address, prefix, 'ipv4');

// For IPv6 only the global range counts as public. That leaves out loopback, link-local, unique-local
// and every form that carries an IPv4 address inside (mapped, NAT64); the rest are carved out below.
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const specialV6 = new net.BlockList();
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
    specialV6.addSubnet(address, prefix, 'ipv6');
}

function isPublicAddress(address) {
    const family = net.isIP(address);
    if (family === 4) return !privateV4.check(address, 'ipv4');
    if (family === 6 && !address.includes('%')) return globalV6.check(address, 'ipv6') && !specialV6.check(address, 'ipv6');
    return false;
}

function isAllowedPrivateHost(hostname) {
    return (process.env.OUTBOUND_PRIVATE_HOSTS || '')
        .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)
        .includes(String(hostname).toLowerCase());
}

const notPublic = () => Object.assign(new Error('The address must be reachable on the public internet'), { code: 'ADDRESS_NOT_PUBLIC' });

/** `dns.lookup` that only returns public addresses, and fails when there are none. */
function publicLookup(hostname, options, callback) {
    dns.lookup(hostname, { ...options, all: true }, (err, found) => {
        if (err) return callback(err);
        const usable = isAllowedPrivateHost(hostname) ? found : found.filter((a) => isPublicAddress(a.address));
        if (!usable.length) return callback(notPublic());
        if (options.all) return callback(null, usable);
        return callback(null, usable[0].address, usable[0].family);
    });
}

// Agents of their own, without keep-alive: a socket opened elsewhere in the app is never reused here.
const httpAgent = new http.Agent({ lookup: publicLookup });
const httpsAgent = new https.Agent({ lookup: publicLookup });

function assertPublicLiteral(url) {
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(hostname) && !isPublicAddress(hostname) && !isAllowedPrivateHost(hostname)) throw notPublic();
}

/** Same host and port, or the same host moved from http to https on the default ports. */
function sameHost(from, to) {
    if (from.hostname !== to.hostname) return false;
    if (from.protocol === to.protocol) return from.port === to.port;
    return from.protocol === 'http:' && !from.port && !to.port;
}

/**
 * An axios request that can only reach public hosts. `privateHeaders` are sent to the host in the URL
 * and are dropped, like a user name and password in the URL, when a redirect leads to another one.
 * @param {import('axios').AxiosRequestConfig & { privateHeaders?: Object }} config
 */
async function publicRequest({ privateHeaders = {}, headers = {}, ...config }) {
    const first = new URL(config.url);
    assertPublicLiteral(first);
    const secret = new Set(Object.keys(privateHeaders).map((h) => h.toLowerCase()));
    return axios.request({
        ...config,
        headers: { ...headers, ...privateHeaders },
        httpAgent,
        httpsAgent,
        proxy: false,
        beforeRedirect: (next) => {
            const target = new URL(next.href);
            assertPublicLiteral(target);
            if (sameHost(first, target)) return;
            delete next.auth;
            for (const name of Object.keys(next.headers)) if (secret.has(name.toLowerCase())) delete next.headers[name];
        }
    });
}

module.exports = { publicRequest, publicLookup, isPublicAddress, sameHost };
