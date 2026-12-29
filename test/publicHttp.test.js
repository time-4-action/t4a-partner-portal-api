const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const http = require('node:http');

require('./support/env');
require('./support/network-guard');
const { isPublicAddress, publicLookup, publicRequest, sameHost } = require('../src/utils/publicHttp');
const { fetchFeed } = require('../src/services/external/externalImport.service');
const { fireCallback } = require('../src/services/callbackWebhook.service');

// One local server answers for every host name below; a fake DNS sends them all to it. Only
// `feeds.test` and `other.test` are on the list of allowed private hosts, which is how the tests
// can follow a request that is let through.
let server;
let port;
let hits;
const realLookup = dns.lookup;
const names = { 'feeds.test': '127.0.0.1', 'other.test': '127.0.0.1', 'inside.test': '127.0.0.1' };

before(async () => {
    server = http.createServer((req, res) => {
        hits.push({ host: req.headers.host.split(':')[0], url: req.url, key: req.headers['x-feed-key'], auth: req.headers.authorization, method: req.method });
        const to = new URL(req.url, 'http://x').searchParams.get('to');
        if (to) res.writeHead(302, { location: to });
        res.end('{"products":[]}');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    dns.lookup = (host, options, cb) => cb(null, [].concat(names[host]).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
});
beforeEach(() => {
    hits = [];
    process.env.OUTBOUND_PRIVATE_HOSTS = 'feeds.test, other.test';
});
after(() => {
    dns.lookup = realLookup;
    delete process.env.OUTBOUND_PRIVATE_HOSTS;
    server.closeAllConnections();
    server.close();
});

const at = (host, path = '/feed.json') => `http://${host}:${port}${path}`;
const redirect = (from, to) => at(from, `/r?to=${encodeURIComponent(to)}`);
const feed = (url) => fetchFeed({ url, authHeaderName: 'X-Feed-Key', authToken: 'feed-key' });
const NOT_PUBLIC = /public internet/;

test('public and other addresses are told apart', () => {
    for (const a of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '100.63.0.1', '192.167.1.1', '2606:4700::1111', '2a00:1450:4001::1']) assert.equal(isPublicAddress(a), true, a);
    for (const a of [
        '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '127.9.9.9', '169.254.169.254', '172.16.0.1', '172.31.255.255', '192.168.1.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
        '::', '::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '::ffff:7f00:1', '64:ff9b::7f00:1', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12::1', 'ff02::1', '2002:7f00:1::', '2001:db8::1', 'not-an-address', ''
    ]) assert.equal(isPublicAddress(a), false, a);
});

test('the lookup hands out public addresses only', async () => {
    const look = (host, options = {}) => new Promise((resolve, reject) => publicLookup(host, options, (err, ...found) => (err ? reject(err) : resolve(found))));
    names['mixed.test'] = ['10.0.0.1', '8.8.8.8', '::1', '2606:4700::1111'];
    assert.deepEqual(await look('mixed.test'), ['8.8.8.8', 4]);
    assert.deepEqual((await look('mixed.test', { all: true }))[0].map((a) => a.address), ['8.8.8.8', '2606:4700::1111']);
    await assert.rejects(look('inside.test'), NOT_PUBLIC);
});

test('a feed on a public host is read over http, with its header', async () => {
    assert.match(JSON.stringify(await feed(at('feeds.test'))), /products/);
    assert.deepEqual(hits.map((h) => [h.host, h.key]), [['feeds.test', 'feed-key']]);
});

test('a feed on a private address is not connected to, however it is written', async () => {
    for (const url of [at('inside.test'), at('127.0.0.1'), at('2130706433'), at('0x7f.1'), at('[::1]'), at('[::ffff:127.0.0.1]')]) {
        await assert.rejects(feed(url), NOT_PUBLIC, url);
    }
    assert.deepEqual(hits, []);
});

test('a redirect to a private address is not followed', async () => {
    for (const to of [at('inside.test'), at('127.0.0.1'), at('[::ffff:127.0.0.1]')]) await assert.rejects(feed(redirect('feeds.test', to)), /public internet|[Rr]edirect/, to);
    assert.deepEqual(hits.map((h) => h.host), ['feeds.test', 'feeds.test', 'feeds.test']);
});

test('a redirect on the same host keeps the header, one to another host drops it', async () => {
    await feed(redirect('feeds.test', '/moved.json'));
    await feed(redirect('feeds.test', at('other.test')));
    assert.deepEqual(hits.map((h) => [h.host, h.key]), [
        ['feeds.test', 'feed-key'], ['feeds.test', 'feed-key'],
        ['feeds.test', 'feed-key'], ['other.test', undefined]
    ]);
});

test('a user name in the feed address goes to its own host only', async () => {
    await publicRequest({ url: redirect('feeds.test', at('other.test')).replace('http://', 'http://user:pass@') });
    assert.ok(hits[0].auth);
    assert.equal(hits[1].auth, undefined);
});

test('the same host moved from http to https counts as the same, the way back does not', () => {
    const same = (a, b) => sameHost(new URL(a), new URL(b));
    assert.equal(same('http://a.test/x', 'https://a.test/x'), true);
    assert.equal(same('https://a.test/x', 'http://a.test/x'), false);
    assert.equal(same('http://a.test/x', 'http://a.test:8080/x'), false);
    assert.equal(same('https://a.test/x', 'https://b.a.test/x'), false);
});

test('a callback is posted to a public host and never to a private one', async () => {
    await fireCallback(at('feeds.test', '/done'), { ok: true });
    await fireCallback(at('inside.test', '/done'), { ok: true });
    await fireCallback(at('127.0.0.1', '/done'), { ok: true });
    await fireCallback('not a url', { ok: true });
    assert.deepEqual(hits.map((h) => [h.host, h.method]), [['feeds.test', 'POST']]);
});
