const { test } = require('node:test');
const assert = require('node:assert/strict');
const dns = require('node:dns');
const http = require('node:http');
require('./support/network-guard');
const { publicRequest } = require('../src/utils/publicHttp');

const REFUSED = { code: 'ENETGUARD' };

test('no test reaches another machine, also not through a request with a lookup of its own', async () => {
    await assert.rejects(publicRequest({ url: 'https://feeds.example.com/feed.json' }), REFUSED);
    await assert.rejects(publicRequest({ url: 'http://8.8.8.8/' }), REFUSED);
    await assert.rejects(fetch('https://example.com/'), (error) => error.cause.code === 'ENETGUARD');
    await assert.rejects(new Promise((resolve, reject) => { dns.lookup('example.com', (error) => (error ? reject(error) : resolve())); }), REFUSED);

    const lookup = (host, options, done) => (options.all ? done(null, [{ address: '8.8.8.8', family: 4 }]) : done(null, '8.8.8.8', 4));
    await assert.rejects(new Promise((resolve, reject) => { http.get('http://feeds.example.com/', { lookup }, resolve).on('error', reject); }), REFUSED);
});
