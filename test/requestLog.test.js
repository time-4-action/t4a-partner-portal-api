const { test } = require('node:test');
const assert = require('node:assert/strict');

const logger = require('../src/middleware/logger');

function logged(url) {
    const lines = [];
    const log = console.log;
    console.log = (line) => lines.push(line);
    try {
        logger({ method: 'GET', url }, {}, () => {});
    } finally {
        console.log = log;
    }
    return lines[0].split(' request to ')[1];
}

test('Shopify install routes are logged without their query, other routes with it', () => {
    for (const path of ['/api/export/shopify/callback', '/api/export/shopify/callback-custom', '/api/export/shopify/entry', '/api/export/Shopify/callback']) {
        assert.equal(logged(`${path}?code=c&state=s&hmac=h`), path);
    }
    assert.equal(logged('/api/product/search?q=sail'), '/api/product/search?q=sail');
});
