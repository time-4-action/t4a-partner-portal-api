/**
 * In-memory stand-ins for everything outside this process: Shopify (Admin GraphQL, OAuth,
 * uninstall), MetaKocka, PNV, Own Source feed URLs, callback URLs, Anthropic and Auth0.
 * Install BEFORE requiring anything from `src/`. The service code itself runs unmodified, so
 * `outbound` is exactly what production would have sent.
 */
const path = require('node:path');
const { Readable } = require('node:stream');

const SRC = path.join(__dirname, '..', '..', 'src');
const outbound = [];

/* ── Auth0: the bearer is a base64 JSON payload instead of a signed token ── */
const ROLES = 'https://time-4-action.com/roles';
const bearer = (payload) => `Bearer ${Buffer.from(JSON.stringify(payload)).toString('base64')}`;
const user = (sub, email, roles = ['export', 'beta']) => bearer({ sub, email, [ROLES]: roles });

function fakeJwtCheck(req, res, next) {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) return next(Object.assign(new Error('Unauthorized'), { status: 401, name: 'UnauthorizedError' }));
    req.auth = { payload: JSON.parse(Buffer.from(header.slice(7), 'base64').toString()) };
    return next();
}

function stubModule(file, exports) {
    const filename = require.resolve(file);
    require.cache[filename] = { id: filename, filename, loaded: true, exports, children: [], paths: [] };
}

/* ── Shopify: one store per shop domain ── */
const LOCATIONS = [
    { id: 'gid://shopify/Location/1', name: 'Main warehouse', isActive: true, fulfillmentService: null },
    { id: 'gid://shopify/Location/2', name: 'Brand corner', isActive: true, fulfillmentService: null },
    { id: 'gid://shopify/Location/3', name: '3PL', isActive: true, fulfillmentService: { id: 'gid://shopify/FulfillmentService/9' } }
];
const PUBLICATIONS = [{ id: 'gid://shopify/Publication/10', name: 'Online Store' }, { id: 'gid://shopify/Publication/11', name: 'Point of Sale' }];

class Store {
    constructor() { this.products = new Map(); this.levels = new Map(); this.born = new Map(); }

    addProduct(key, { title = '', vendor = 'Fake shop', createdAt = new Date(), descriptionHtml = '', tags = [], status = 'ACTIVE', options = [], variants = [], media = [], publications = [] }) {
        const id = `gid://shopify/Product/${key}`;
        this.born.set(id, { vendor, createdAt: createdAt.toISOString() });
        this.products.set(id, {
            id, title, descriptionHtml, tags, status, media, publications,
            options: options.map((o, i) => ({ id: `${id}/o${i}`, name: o.name, position: i + 1, optionValues: (o.values || []).map((v, j) => ({ id: `${id}/o${i}v${j}`, name: v.name || v })) })),
            variants: variants.map((v) => this.variant(v))
        });
        return this.products.get(id);
    }

    variant({ sku, barcode = null, price = '0.00', compareAtPrice = null, tracked = true }) {
        return { id: `gid://shopify/ProductVariant/${sku}`, sku, barcode, price, compareAtPrice, inventoryItem: tracked ? { id: `gid://shopify/InventoryItem/${sku}` } : null, media: { nodes: [] } };
    }

    allVariants() { return [...this.products.values()].flatMap((p) => p.variants.map((v) => ({ ...v, product: { id: p.id } }))); }

    node(id) {
        if (id.includes('/InventoryItem/')) return { id, inventoryLevels: { nodes: [...(this.levels.get(id)?.keys() || [])].map((l) => ({ location: { id: l } })) } };
        if (id.includes('/ProductVariant/')) return this.allVariants().find((v) => v.id === id) || null;
        const p = this.products.get(id);
        return p ? { ...p, resourcePublications: { nodes: p.publications.map((x) => ({ isPublished: true, publication: { id: x } })) } } : null;
    }

    setLevel(item, location, quantity) {
        if (!this.levels.has(item)) this.levels.set(item, new Map());
        this.levels.get(item).set(location, quantity);
    }

    run(op, v) {
        const ok = { userErrors: [] };
        const items = v.input?.quantities?.map((q) => q.inventoryItemId) ?? (v.inventoryItemId ? [v.inventoryItemId] : []);
        if (world.refuseDeleted && ['InventorySet', 'InventoryActivate', 'InventoryBulkToggleActivation'].includes(op)) {
            const known = new Set([...this.products.values()].flatMap((p) => p.variants.map((x) => x.inventoryItem?.id)));
            if (items.some((id) => !known.has(id))) return { [`${op[0].toLowerCase()}${op.slice(1)}`.replace(/^inventorySet$/, 'inventorySetQuantities')]: { userErrors: [{ message: 'The product could not be found.' }] } };
        }
        const nodes = () => ({ nodes: v.ids.map((id) => this.node(id)) });
        switch (op) {
            case 'Locations': return { locations: { edges: LOCATIONS.map((node) => ({ node })) } };
            case 'Publications': return { publications: { nodes: PUBLICATIONS } };
            case 'ShopInfo': return { shop: { name: 'Fake shop', myshopifyDomain: 'fake.myshopify.com', currencyCode: 'EUR' } };
            case 'WebhookCreate': return { webhookSubscriptionCreate: ok };
            case 'ProductMarks': return { nodes: v.ids.map((id) => {
                const p = this.products.get(id);
                return p ? { id, title: p.title, tags: p.tags, ...this.born.get(id), variantsCount: { count: p.variants.length }, variants: { nodes: p.variants.map(({ sku }) => ({ sku })) } } : null;
            }) };
            case 'Nodes': case 'ProductContent': case 'VariantPrices': case 'ProductPublications': case 'ProductOptions': case 'ProductOptionValues': case 'InventoryItemLocations': return nodes();
            case 'VariantsByField': {
                const terms = [...v.query.matchAll(/(sku|barcode):'((?:\\.|[^'])*)'/g)].map((m) => [m[1], m[2].replace(/\\(.)/g, '$1')]);
                const hits = this.allVariants().filter((x) => terms.some(([f, t]) => x[f] === t));
                return { productVariants: { edges: hits.map((node) => ({ node })), pageInfo: { hasNextPage: false, endCursor: null } } };
            }
            case 'InventorySet': for (const q of v.input.quantities) this.setLevel(q.inventoryItemId, q.locationId, q.quantity); return { inventorySetQuantities: ok };
            case 'InventoryActivate': this.setLevel(v.inventoryItemId, v.locationId, v.available); return { inventoryActivate: ok };
            case 'InventoryBulkToggleActivation': for (const u of v.inventoryItemUpdates) this.setLevel(v.inventoryItemId, u.locationId, 0); return { inventoryBulkToggleActivation: ok };
            case 'VariantsPrice': {
                const p = this.products.get(v.productId);
                if (!p) return { productVariantsBulkUpdate: { userErrors: [{ message: 'Product does not exist' }] } };
                for (const x of v.variants) Object.assign(p.variants.find((y) => y.id === x.id), x);
                return { productVariantsBulkUpdate: ok };
            }
            case 'ProductUpdate': Object.assign(this.products.get(v.product.id), v.product); return { productUpdate: ok };
            case 'ProductUpdateMedia': {
                const p = this.products.get(v.product.id);
                for (const m of v.media) p.media.push({ id: `${p.id}/m${p.media.length}`, alt: m.alt, status: 'READY' });
                return { productUpdate: ok };
            }
            case 'ProductMedia': { const p = this.products.get(v.id); return { product: p && { media: { nodes: p.media }, variants: { nodes: p.variants } } }; }
            case 'VariantAppendMedia': {
                const p = this.products.get(v.productId);
                for (const x of v.variantMedia) p.variants.find((y) => y.id === x.variantId).media.nodes.push(...x.mediaIds.map((id) => p.media.find((m) => m.id === id)));
                return { productVariantAppendMedia: ok };
            }
            case 'VariantDetachMedia': return { productVariantDetachMedia: ok };
            case 'ProductReorderMedia': return { productReorderMedia: { mediaUserErrors: [] } };
            case 'ProductDeleteMedia': return { productDeleteMedia: { mediaUserErrors: [] } };
            case 'ProductOptionUpdate': case 'ProductOptionValuesUpdate': return { productOptionUpdate: ok };
            case 'Publish': { const p = this.products.get(v.id); p.publications = [...new Set([...p.publications, ...v.input.map((x) => x.publicationId)])]; return { publishablePublish: ok }; }
            case 'Unpublish': return { publishableUnpublish: ok };
            case 'ProductSet': {
                if (world.lose?.(v.input) === 'request') throw httpError(502);
                if (world.refuse?.(v.input)) return { productSet: { product: null, userErrors: [{ message: 'Not allowed' }] } };
                const i = v.input;
                const p = this.addProduct(`new-${i.variants[0].inventoryItem.sku}`, {
                    title: i.title, vendor: i.vendor, descriptionHtml: i.descriptionHtml, tags: i.tags, status: i.status, options: i.productOptions,
                    variants: i.variants.map((x) => ({ sku: x.inventoryItem.sku, barcode: x.barcode, price: x.price, compareAtPrice: x.compareAtPrice }))
                });
                for (const x of i.variants) for (const q of x.inventoryQuantities) this.setLevel(`gid://shopify/InventoryItem/${x.inventoryItem.sku}`, q.locationId, q.quantity);
                p.media = (world.picturesLater ? [] : i.files || []).map((f, n) => ({ id: `${p.id}/m${n}`, alt: f.alt, status: 'READY' }));
                if (world.lose?.(v.input) === 'answer') throw httpError(502);
                return { productSet: { product: { id: p.id, variants: { nodes: p.variants } }, userErrors: [] } };
            }
            case 'VariantsBulkCreate': {
                const p = this.products.get(v.productId);
                const made = v.variants.map((x) => this.variant({ sku: x.inventoryItem.sku, barcode: x.barcode, price: x.price, compareAtPrice: x.compareAtPrice }));
                p.variants.push(...made);
                return { productVariantsBulkCreate: { productVariants: made, userErrors: [] } };
            }
            default: throw new Error(`Fake Shopify does not know the operation ${op}`);
        }
    }
}

const stores = new Map();
const store = (shop) => { if (!stores.has(shop)) stores.set(shop, new Store()); return stores.get(shop); };

/* ── MetaKocka, PNV and feeds: set by the test ── */
const world = { stock: [], pricelists: {}, csv: '', feeds: {}, ai: null, tokens: 0 };
/*
 * Also set by a test, and kept by `reset`:
 *   before(method, url)  runs before every call and can hold it up
 *   renewals             { shop: refresh token }, the only one Shopify still accepts for the shop
 *   picturesLater        a created product gets its pictures only from the picture step
 *   refuse(input)        Shopify does not create this product
 *   lose(input)          'request': the product is not made, 'answer': it is made; both answer with a 502
 *   refuseDeleted        no stock for the items of deleted products
 */

function reset() {
    stores.clear();
    Object.assign(world, { stock: [], pricelists: {}, csv: '', feeds: {}, ai: null, tokens: 0 });
}

const httpError = (status) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

async function route(method, url, body, config) {
    let m;
    await world.before?.(method, url);
    if ((m = /^https:\/\/([^/]+)\/admin\/api\/[^/]+\/graphql\.json$/.exec(url))) {
        const [, kind, op] = /^\s*(query|mutation)\s+(\w+)/.exec(body.query) || [];
        if (kind === 'mutation') {
            const { idempotencyKey, ...variables } = body.variables;
            outbound.push({ to: 'shopify', shop: m[1], op, variables: structuredClone(variables), token: config.headers['X-Shopify-Access-Token'] });
        }
        return { status: 200, headers: {}, data: { data: structuredClone(store(m[1]).run(op, body.variables)) } };
    }
    if ((m = /^https:\/\/([^/]+)\/admin\/oauth\/access_token$/.exec(url))) {
        if (world.renewals && body.grant_type === 'refresh_token') {
            if (world.renewals[m[1]] !== body.refresh_token) throw httpError(400);
            world.renewals[m[1]] = `shprt_${world.tokens + 1}`;
        }
        const n = ++world.tokens;
        outbound.push({ to: 'shopify-oauth', shop: m[1], grant: body.grant_type || 'code', clientId: body.client_id });
        return { status: 200, data: { access_token: `shpat_${n}`, refresh_token: `shprt_${n}`, expires_in: 3600, refresh_token_expires_in: 7776000, scope: 'read_products,write_products,read_publications' } };
    }
    if ((m = /^https:\/\/([^/]+)\/admin\/api\/[^/]+\/api_permissions\/current\.json$/.exec(url))) {
        outbound.push({ to: 'shopify-uninstall', shop: m[1] });
        return { status: 200, data: {} };
    }
    if (url.includes('metakocka') && url.includes('warehouse_stock')) return { status: 200, data: { stock_list: body.offset === '0' ? world.stock : [] } };
    if (url.includes('metakocka') && url.includes('product_list')) {
        const pricelist = world.pricelists[body.code];
        return { status: 200, data: { product_list: pricelist ? [{ pricelist }] : [] } };
    }
    if (url === 'https://pnv.example.test/export') return { status: 200, data: { download_link: 'files/products.csv' } };
    if (url === 'https://pnv.example.test/files/products.csv') return { status: 200, data: Readable.from([world.csv]) };
    if (url === 'https://pnv.example.test') return { status: 200, data: '' };
    if (url in world.feeds) {
        const feed = world.feeds[url];
        if (typeof feed === 'number') throw httpError(feed);
        return { status: 200, data: typeof feed === 'string' ? feed : JSON.stringify(feed) };
    }
    if (url.startsWith('https://callback.example.test')) { outbound.push({ to: 'callback', url, body: structuredClone(body) }); return { status: 200, data: {} }; }
    throw new Error(`Unexpected outbound ${method} ${url}`);
}

function install() {
    require('./network-guard');
    const axios = require('axios');
    axios.request = ({ url, method = 'GET', data = null, ...config }) => route(method.toUpperCase(), url, data, config);
    axios.post = (url, body, config = {}) => route('POST', url, body, config);
    axios.get = (url, config = {}) => route('GET', url, null, config);
    axios.head = (url, config = {}) => route('HEAD', url, null, config);
    axios.delete = (url, config = {}) => route('DELETE', url, null, config);

    class APIError extends Error {}
    class Anthropic {
        constructor() {
            this.messages = {
                create: async (request) => {
                    if (!world.ai) throw new Error('No fake AI answer set');
                    const answer = await world.ai(request);
                    return { stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 20 }, content: [{ type: 'text', text: JSON.stringify(answer) }] };
                }
            };
        }
    }
    Anthropic.APIError = APIError;
    stubModule('@anthropic-ai/sdk', Anthropic);
    stubModule(path.join(SRC, 'middleware', 'auth0.js'), fakeJwtCheck);
}

module.exports = { install, reset, outbound, store, world, user, SRC };
