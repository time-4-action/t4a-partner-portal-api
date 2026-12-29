const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { generateKeyPairSync, createSign } = require('crypto');
const express = require('express');

// A local issuer signs the tokens; no database, so a request that passes the checks ends in 4xx/5xx
// other than 401/403.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
let issuer;
let server;
let idp;
let base;

function token(roles) {
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: 'RS256', typ: 'JWT', kid: 'k' });
    const body = b64({ iss: issuer, aud: 'test-api', sub: 'auth0|t', iat: now, exp: now + 300, 'https://time-4-action.com/roles': roles });
    return `${head}.${body}.${createSign('RSA-SHA256').update(`${head}.${body}`).sign(privateKey, 'base64url')}`;
}
const listen = (handler) => new Promise((resolve) => {
    const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
});

before(async () => {
    idp = await listen((req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(req.url.includes('openid-configuration')
            ? { issuer, jwks_uri: `${issuer}jwks`, id_token_signing_alg_values_supported: ['RS256'] }
            : { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256', use: 'sig' }] }));
    });
    issuer = `http://127.0.0.1:${idp.address().port}/`;
    process.env.AUTH0_ISSUER_BASE_URL = issuer;
    process.env.AUTH0_AUDIENCE = 'test-api';
    process.env.MONGO_URI = 'mongodb://127.0.0.1:1/none';
    // Only read while the modules load; nothing here reaches a real service.
    for (const k of ['MONGO_DB_NAME', 'ANTHROPIC_API_KEY']) process.env[k] = 'test';
    const app = express();
    app.use(express.json());
    app.use('/api/export', require('../src/routes/export'));
    server = await listen(app);
    base = `http://127.0.0.1:${server.address().port}/api/export`;
});
after(() => { server.close(); idp.close(); });

const id = '0123456789abcdef01234567';
const CLOSED = [
    ['GET', '/exports'], ['POST', '/exports'], ['GET', `/exports/${id}`], ['GET', `/exports/${id}/ai-status`], ['PUT', `/exports/${id}`], ['DELETE', `/exports/${id}`],
    ['GET', '/categories'], ['GET', `/categories/by-export/${id}`], ['POST', '/categories'], ['POST', '/categories/import'], ['PUT', `/categories/${id}`], ['DELETE', `/categories/by-export/${id}`], ['DELETE', `/categories/${id}`],
    ['GET', `/product/tsv/${id}`], ['GET', '/product/with-ai-categories'], ['PUT', `/product/${id}/ai-category`], ['DELETE', `/product/${id}/ai-category/${id}`], ['DELETE', `/product/ai-categories/export/${id}`],
    ['GET', `/custom-export/${id}/csv`], ['GET', `/custom-export/${id}/json`], ['GET', `/custom-export/${id}/xml`],
];
const status = async (method, path, headers = {}) => (await fetch(base + path, { method, headers })).status;

for (const [method, path] of CLOSED) {
    test(`${method} ${path} needs a login with the export role`, async () => {
        assert.equal(await status(method, path), 401);
        assert.equal(await status(method, path, { authorization: `Bearer ${token([])}` }), 403);
        const allowed = await status(method, path, { authorization: `Bearer ${token(['export'])}` });
        assert.ok(![401, 403].includes(allowed), `got ${allowed}`);
    });
}

test('the public product list stays open', async () => {
    for (const path of ['/product', '/product/search', '/product/some-code']) {
        assert.ok(![401, 403].includes(await status('GET', path)), path);
    }
});
