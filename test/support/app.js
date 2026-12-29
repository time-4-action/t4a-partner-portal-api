/**
 * The real API on a local port, with everything outside it faked: the database (`store.js`), the
 * login (the bearer is a base64 JSON payload), and Shopify. A connection to anything but this
 * machine is refused, so a missing fake fails the test instead of reaching somebody.
 *
 * Require this file before anything from `src/`.
 */
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guarded(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = typeof first === 'object' ? first.host || 'localhost' : args[1];
    if (first?.lookup || /^(localhost|127\.0\.0\.1|::1)$/.test(host)) return connect.apply(this, args);
    process.nextTick(() => this.destroy(new Error(`Blocked by the tests: ${host}`)));
    return this;
};

const store = require('./store');
const axios = require('axios');
const { createHmac } = require('node:crypto');

const ROLES = 'https://time-4-action.com/roles';
const auth = require.resolve('../../src/middleware/auth0');
require.cache[auth] = {
    id: auth, filename: auth, loaded: true, children: [], paths: [],
    exports: (req, res, next) => {
        const [, token] = /^Bearer (.+)$/.exec(req.headers.authorization || '') || [];
        if (!token) return next(Object.assign(new Error('Unauthorized'), { status: 401 }));
        req.auth = { payload: JSON.parse(Buffer.from(token, 'base64').toString()) };
        return next();
    }
};

// ─── Shopify ────────────────────────────────────────────────────────────────

const LOCATION = 'gid://shopify/Location/1';
/** What reached Shopify: `{ shop, op, variables? }`. Reads are left out, except the OAuth calls. */
const sent = [];
/** The SKUs every fake store carries. */
const skus = new Set();
let tokens = 0;
/** What a test does while Shopify is answering: `(op, shop) => Promise`. Throw to answer with an error. */
const during = { call: null };

function graphql(shop, { query, variables: v }) {
    const [, kind, op] = /^\s*(query|mutation)\s+(\w+)/.exec(query);
    if (kind === 'mutation') sent.push({ shop, op, variables: v });
    switch (op) {
        case 'Locations': return { locations: { edges: [{ node: { id: LOCATION, name: 'Main', isActive: true, fulfillmentService: null } }] } };
        case 'ShopInfo': return { shop: { name: 'Test shop', myshopifyDomain: shop, currencyCode: 'EUR' } };
        case 'Nodes': case 'InventoryItemLocations': return { nodes: v.ids.map((id) => ({ id, inventoryLevels: { nodes: [{ location: { id: LOCATION } }] } })) };
        case 'VariantsByField': return {
            productVariants: {
                edges: [...skus].filter((sku) => v.query.includes(`sku:'${sku}'`)).map((sku) => ({
                    node: { id: `gid://shopify/ProductVariant/${sku}`, sku, barcode: null, inventoryItem: { id: `gid://shopify/InventoryItem/${sku}` }, product: { id: `gid://shopify/Product/${sku}` } }
                })),
                pageInfo: { hasNextPage: false, endCursor: null }
            }
        };
        case 'WebhookCreate': return { webhookSubscriptionCreate: { userErrors: [] } };
        case 'InventoryActivate': return { inventoryActivate: { userErrors: [] } };
        case 'InventorySet': return { inventorySetQuantities: { userErrors: [] } };
        default: throw new Error(`The fake Shopify does not know ${op}`);
    }
}

axios.post = async (url, body) => {
    const [, shop, path] = /^https:\/\/([^/]+)\/admin\/(.+)$/.exec(url) || [];
    if (path === 'oauth/access_token') {
        const n = ++tokens;
        const op = body.grant_type ? 'refresh' : 'exchange';
        sent.push({ shop, op, client: body.client_id });
        await during.call?.(op, shop);
        return { data: { access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600, refresh_token_expires_in: 7776000, scope: 'read_products,write_products' } };
    }
    if (path?.endsWith('graphql.json')) await during.call?.('graphql', shop);
    if (path?.endsWith('graphql.json')) return { status: 200, headers: {}, data: { data: graphql(shop, body) } };
    throw new Error(`Unexpected POST ${url}`);
};
axios.delete = async (url) => {
    const shop = new URL(url).hostname;
    sent.push({ shop, op: 'uninstall' });
    await during.call?.('uninstall', shop);
    return { data: {} };
};

/** The signed query Shopify sends the browser back with. */
function signed(query, secret = process.env.SHOPIFY_API_SECRET) {
    const params = { code: 'code', timestamp: '1', ...query };
    const message = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
    return new URLSearchParams({ ...params, hmac: createHmac('sha256', secret).update(message).digest('hex') });
}

// ─── The API ────────────────────────────────────────────────────────────────

let server;
const partner = (sub, extra = {}) => ({ sub, email: `${sub}@example.com`, [ROLES]: ['export', 'beta'], ...extra });
const staff = partner('staff', { [ROLES]: ['export', 'admin'] });

async function api(method, path, { as, body, headers = {} } = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`, {
        method,
        redirect: 'manual',
        headers: {
            ...(as ? { authorization: `Bearer ${Buffer.from(JSON.stringify(as)).toString('base64')}` } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
            ...headers
        },
        body: body && JSON.stringify(body)
    });
    const text = await res.text();
    const json = /json/.test(res.headers.get('content-type')) ? JSON.parse(text) : null;
    const location = res.headers.get('location');
    return { status: res.status, body: json, text, location: location && new URL(location) };
}

const { encryptToken } = require('../../src/services/shopify/crypto.service');

/** A linked store, as the database holds it. */
const connection = (ownerSub, shopDomain, extra = {}) => ({
    ownerSub, ownerEmail: ownerSub && `${ownerSub}@example.com`, shopDomain, status: 'active', authMethod: 'oauth',
    accessTokenEnc: encryptToken('stored-access'), refreshTokenEnc: encryptToken('stored-refresh'),
    tokenExpiresAt: new Date(Date.now() + 3600e3), shopifyLocationId: LOCATION,
    scopes: ['read_products'], config: { ownership: 'stock_only', syncStock: true }, installedAt: new Date(), ...extra
});

module.exports = {
    store, sent, skus, during, signed, partner, staff, api, connection, LOCATION,
    async start() {
        await store.start();
        const { app } = require('../../src/app');
        server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    },
    async reset() {
        await store.clear();
        sent.length = 0;
        during.call = null;
        skus.clear();
    },
    async stop() {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        await store.stop();
    }
};
