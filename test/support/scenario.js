/**
 * Runs one behaviour scenario against a freshly seeded database and compares everything it saw —
 * HTTP answers, return values, outgoing calls and what changed in the database — with a recorded
 * golden file. `UPDATE_GOLDEN=1` rewrites the files; they were recorded from the MongoDB version.
 */
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const fakes = require('./fakes');
const backend = require('./backend');
const { normalise, keepIds } = require('./normalise');
const { seeds } = require('./fixtures');

const GOLDEN = path.join(__dirname, '..', 'golden');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const byJson = (a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

let base;
async function quiet() {
    let last;
    for (;;) {
        await sleep(60);
        const now = JSON.stringify(await Promise.all(['export_configs', 'partner_activity', 'activity_log'].map((c) => backend.dump(c))));
        if (now === last) return;
        last = now;
    }
}

async function call(method, url, { as, key, headers = {}, body } = {}) {
    const res = await fetch(base + url, {
        method, redirect: 'manual',
        headers: { ...(as ? { authorization: as } : {}), ...(key ? { 'x-api-key': key } : {}), ...(body !== undefined && !headers['content-type'] ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body)
    });
    const text = await res.text();
    if (url.includes('/custom-export/')) await quiet(); // the activity rollup and access list are written after the answer
    const type = res.headers.get('content-type') || '';
    return {
        status: res.status,
        ...(res.headers.get('location') ? { location: res.headers.get('location') } : {}),
        ...(type.includes('json') ? {} : { type }),
        body: type.includes('json') ? JSON.parse(text) : text
    };
}

async function snapshot() {
    return Object.fromEntries(await Promise.all(backend.COLLECTIONS.map(async (c) => [c, await backend.dump(c)])));
}

/** Waits for fire-and-forget work: no run or import in progress and a database that stays the same. */
async function settled(extra = () => true) {
    const queue = require('../../src/services/shopify/shopifyQueue.service');
    const imports = require('../../src/services/external/externalImport.service');
    const shops = [...seeds.shopify_connections.map((c) => c.shopDomain), ...seeds.own_sources.map((s) => `feed:${s.feedId}`)];
    const busy = () => shops.some((s) => queue.isBusy(s)) || seeds.own_sources.some((s) => imports.isBusy(s.feedId));
    let last;
    let same = 0;
    for (let i = 0; i < 400; i++) {
        await sleep(25);
        const now = JSON.stringify(await snapshot());
        same = now === last && !busy() ? same + 1 : 0;
        if (same >= 3 && await extra()) return;
        last = now;
    }
    throw new Error('The database never settled');
}

function changes(before, after) {
    const out = {};
    for (const c of backend.COLLECTIONS) {
        const old = new Map(before[c].map((d) => [String(d._id), JSON.stringify(normalise(d))]));
        const added = [];
        const changed = [];
        for (const doc of after[c]) {
            const id = String(doc._id);
            const now = normalise(doc);
            if (!old.has(id)) added.push(now);
            else if (old.get(id) !== JSON.stringify(now)) changed.push(now);
            old.delete(id);
        }
        const entry = {};
        if (added.length) entry.added = added.sort(byJson);
        if (changed.length) entry.changed = changed.sort(byJson);
        if (old.size) entry.removed = [...old.keys()].sort();
        if (Object.keys(entry).length) out[c] = entry;
    }
    return out;
}

function suite(name, scenarios) {
    const file = path.join(GOLDEN, `${name}.json`);
    const golden = process.env.UPDATE_GOLDEN ? {} : JSON.parse(fs.readFileSync(file, 'utf8'));
    let server;

    test(name, async (t) => {
        await backend.start();
        const { app } = require('../../src/app');
        server = app.listen(0, '127.0.0.1');
        await new Promise((r) => { server.once('listening', r); });
        base = `http://127.0.0.1:${server.address().port}`;
        keepIds(seeds);
        try {
            for (const [title, run] of Object.entries(scenarios)) {
                await t.test(title, async () => {
                    await backend.clear();
                    for (const c of backend.COLLECTIONS) await backend.seed(c, structuredClone(seeds[c]));
                    fakes.outbound.length = 0;
                    fakes.reset();
                    const before = await snapshot();
                    const seen = [];
                    const record = (label, value) => { seen.push({ [label]: normalise(value) }); return value; };
                    const http = async (method, url, options = {}) => {
                        const answer = await call(method, url, options);
                        return record(`${method} ${url}`, options.sort ? options.sort(answer) : answer);
                    };
                    await run({ http, call, record, settled, sleep });
                    await settled();
                    const result = JSON.parse(JSON.stringify({ seen, outbound: normalise(fakes.outbound).sort(byJson), database: changes(before, await snapshot()) }));
                    if (process.env.UPDATE_GOLDEN) golden[title] = result;
                    else assert.deepEqual(result, golden[title]);
                });
            }
        } finally {
            server.close();
            server.closeAllConnections();
            await backend.stop();
        }
        if (process.env.UPDATE_GOLDEN) fs.writeFileSync(file, `${JSON.stringify(golden, null, 1)}\n`);
        else assert.deepEqual(Object.keys(golden), Object.keys(scenarios), 'every recorded scenario still runs');
    });
}

const hmacOf = (query, secret) => crypto.createHmac('sha256', secret).update(Object.keys(query).sort().map((k) => `${k}=${query[k]}`).join('&')).digest('hex');

module.exports = { suite, settled, sleep, hmacOf };
