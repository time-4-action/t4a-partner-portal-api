const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const t = require('../support/app');
const { createHmac } = require('node:crypto');
const { store, sent, during, signed, api, partner, connection } = t;

const cleanup = require('../../src/services/shopify/pendingCleanup.service');
const { decryptToken, encryptToken, hashClaimToken } = require('../../src/services/shopify/crypto.service');

before(t.start);
beforeEach(t.reset);
after(t.stop);

const SHOP = 'ana-shop.myshopify.com';
const ana = partner('ana');
const ben = partner('ben');
const PORTAL = '/integrations/shopify';
const PRERELEASE = '/integrations/shopify-prerelease';

const stores = (query = {}) => store.rows('shopify_connections', query);
const ops = (op) => sent.filter((s) => s.op === op);
const claim = (as, location) => api('POST', '/export/shopify/connection/claim', { as, body: { shop: location.searchParams.get('shop'), claimToken: location.searchParams.get('claim') } });
const decline = (as, location) => api('POST', '/export/shopify/connection/decline', { as, body: { shop: location.searchParams.get('shop'), claimToken: location.searchParams.get('claim') } });

/** "Connect" in the portal: returns the signed state Shopify gets. */
async function startInPortal(as) {
    const res = await api('GET', `/export/shopify/connect?shop=${SHOP}`, { as });
    assert.equal(res.status, 200);
    return new URL(res.body.url).searchParams.get('state');
}
/** The merchant opens the App URL (or installs from the Shopify App Store). */
async function openAppUrl() {
    return api('GET', `/export/shopify/entry?${signed({ shop: SHOP })}`);
}
/** Shopify sends the browser back after the merchant approved. */
const approve = async (state, { custom = null } = {}) =>
    (await api('GET', `/export/shopify/callback${custom ? '-custom' : ''}?${signed({ shop: SHOP, state }, custom || undefined)}`)).location;

async function startCustom(as, path = 'connect-custom-oauth', body = { shop: SHOP, clientId: 'own-app', clientSecret: 'own-secret' }) {
    const res = await api(path === 'connect-custom-oauth' ? 'POST' : 'GET', `/export/shopify/${path}`, { as, ...(path === 'connect-custom-oauth' ? { body } : {}) });
    assert.equal(res.status, 200, res.text);
    return new URL(res.body.url).searchParams.get('state');
}

// ─── Installs that link a store ─────────────────────────────────────────────

test('connect from the portal: the account that started it links the store when it is back, signed in', async () => {
    const back = await approve(await startInPortal(ana));
    assert.equal(back.pathname, PORTAL);
    assert.equal(back.searchParams.get('shop'), SHOP);
    assert.equal((await stores())[0].ownerSub, null);

    const res = await claim(ana, back);
    assert.equal(res.status, 200);
    assert.equal(res.body.connection.connected, true);
    const [row, ...rest] = await stores();
    assert.equal(rest.length, 0);
    assert.equal(row.ownerSub, 'ana');
    assert.equal(row.ownerEmail, 'ana@example.com');
    assert.equal(row.status, 'active');
    assert.equal(row.claimTokenHash, undefined);
    assert.equal(row.startedBy, undefined);
    assert.equal((await claim(ana, back)).status, 200, 'a reload claims again without an error');
});

test('an install started by one account cannot be claimed by another', async () => {
    const back = await approve(await startInPortal(ben));
    const res = await claim(ana, back);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'FORBIDDEN');
    assert.equal((await stores({ status: 'active' })).length, 0);
});

test('install from the App URL or the App Store: welcome page, then any approved partner claims it', async () => {
    const entry = await openAppUrl();
    assert.equal(entry.location.hostname, SHOP);
    const back = await approve(entry.location.searchParams.get('state'));
    assert.equal(back.pathname, '/shopify-welcome');
    assert.equal((await claim(ana, back)).status, 200);
    assert.equal((await stores())[0].ownerSub, 'ana');
});

test('connect with a pasted token links the store at once', async () => {
    const res = await api('POST', '/export/shopify/connect-custom', { as: ana, body: { shop: SHOP, accessToken: 'shpat_x' } });
    assert.equal(res.status, 200);
    const [row] = await stores();
    assert.deepEqual([row.ownerSub, row.status, row.authMethod], ['ana', 'active', 'custom_app']);
});

test('connect with an own app: the claim keeps that app\'s credentials', async () => {
    const back = await approve(await startCustom(ana), { custom: 'own-secret' });
    assert.equal(back.pathname, PRERELEASE);
    assert.equal(ops('exchange')[0].client, 'own-app');
    assert.equal((await store.rows('shopify_app_registrations')).length, 0);
    assert.equal((await claim(ben, back)).status, 403);
    assert.equal((await claim(ana, back)).status, 200);
    const [row] = await stores();
    assert.deepEqual([row.ownerSub, row.status, row.authMethod, row.appClientId], ['ana', 'active', 'custom_oauth', 'own-app']);
    assert.equal(decryptToken(row.appClientSecretEnc), 'own-secret');
});

test('a second shared-app install of the same shop drops the own app\'s credentials of the first', async () => {
    await approve(await startCustom(ana), { custom: 'own-secret' });
    const back = await approve(await startInPortal(ana));
    assert.equal((await claim(ana, back)).status, 200);
    const [row, ...rest] = await stores();
    assert.equal(rest.length, 0);
    assert.deepEqual([row.authMethod, row.appClientId, row.appClientSecretEnc], ['oauth', null, null]);
});

// ─── Reconnecting an own store ──────────────────────────────────────────────

const settings = { ownership: 'stock_only', syncStock: true, titlePrefix: 'KEEP -' };

test('connect again while the store is active: tokens are refreshed in place, without a claim', async () => {
    const id = await store.seed('shopify_connections', connection('ana', SHOP, { config: settings }));
    const back = await approve(await startInPortal(ana));
    assert.equal(back.searchParams.get('shopify'), 'connected');
    const [row, ...rest] = await stores();
    assert.equal(rest.length, 0);
    assert.equal(row._id.toString(), id);
    assert.equal(decryptToken(row.accessTokenEnc).startsWith('access-'), true);
    assert.equal(row.config.titlePrefix, 'KEEP -');
});

for (const status of ['error', 'uninstalled']) {
    test(`connect again a store in status ${status}: the claim keeps its id and settings`, async () => {
        const id = await store.seed('shopify_connections', connection('ana', SHOP, { status, config: settings }));
        const back = await approve(await startInPortal(ana));
        assert.equal((await claim(ana, back)).status, 200);
        const [row, ...rest] = await stores();
        assert.equal(rest.length, 0);
        assert.equal(row._id.toString(), id);
        assert.equal(row.status, 'active');
        assert.equal(row.config.titlePrefix, 'KEEP -');
        assert.equal(row.shopifyLocationId, t.LOCATION);
    });
}

for (const status of ['active', 'error']) {
    test(`reconnect with the stored own app, from status ${status}`, async () => {
        const id = await store.seed('shopify_connections', connection('ana', SHOP, { status, authMethod: 'custom_oauth', appClientId: 'own-app', appClientSecretEnc: encryptToken('own-secret'), config: settings }));
        const back = await approve(await startCustom(ana, `connection/${id}/reconnect-custom`), { custom: 'own-secret' });
        assert.equal(back.pathname, PRERELEASE);
        if (status === 'active') assert.equal(back.searchParams.get('shopify'), 'connected');
        else assert.equal((await claim(ana, back)).status, 200);
        const [row, ...rest] = await stores();
        assert.equal(rest.length, 0);
        assert.deepEqual([row._id.toString(), row.status, row.authMethod, row.appClientId, row.config.titlePrefix], [id, 'active', 'custom_oauth', 'own-app', 'KEEP -']);
    });
}

test('opening the app of a linked store goes to the portal', async () => {
    await store.seed('shopify_connections', connection('ana', SHOP));
    const res = await openAppUrl();
    assert.equal(res.location.pathname, PORTAL);
    assert.equal(res.location.searchParams.get('shop'), SHOP);
});

// ─── A store that is active under another account ───────────────────────────

test('a store that is active under another account is not taken over, and its tokens stay valid', async () => {
    await store.seed('shopify_connections', connection('ana', SHOP));
    const [before] = await stores();

    const portal = await approve(await startInPortal(ben));
    assert.equal(portal.searchParams.get('reason'), 'STORE_IN_USE');
    const custom = await approve(await startCustom(ben), { custom: 'own-secret' });
    assert.equal(custom.searchParams.get('reason'), 'STORE_IN_USE');
    const pasted = await api('POST', '/export/shopify/connect-custom', { as: ben, body: { shop: SHOP, accessToken: 'shpat_x' } });
    assert.equal(pasted.status, 409);
    assert.equal(pasted.body.code, 'STORE_IN_USE');

    assert.deepEqual(ops('exchange'), []);
    assert.deepEqual(await stores(), [before]);
});

test('a store linked while another install was waiting is not taken over by the claim', async () => {
    const entry = await openAppUrl();
    const back = await approve(entry.location.searchParams.get('state'));
    await store.seed('shopify_connections', connection('ana', SHOP));
    const res = await claim(ben, back);
    assert.equal(res.status, 409);
    assert.deepEqual((await stores({ status: 'active' })).map((r) => r.ownerSub), ['ana']);
});

test('an App URL install approved after the store was linked opens the portal without new tokens', async () => {
    const entry = await openAppUrl();
    await store.seed('shopify_connections', connection('ana', SHOP));
    const back = await approve(entry.location.searchParams.get('state'));
    assert.equal(back.pathname, PORTAL);
    assert.deepEqual(ops('exchange'), []);
});

test('two accounts that already share a store both keep it and can both reconnect', async () => {
    await store.seed('shopify_connections', connection('ana', SHOP), connection('ben', SHOP));
    for (const who of [ana, ben]) {
        const back = await approve(await startInPortal(who));
        assert.equal(back.searchParams.get('shopify'), 'connected');
    }
    assert.deepEqual((await stores({ status: 'active' })).map((r) => r.ownerSub).sort(), ['ana', 'ben']);
});

test('a store another account disconnected or uninstalled can be linked', async () => {
    await store.seed('shopify_connections', connection('ana', SHOP, { status: 'uninstalled' }));
    const back = await approve(await startInPortal(ben));
    assert.equal((await claim(ben, back)).status, 200);
    assert.deepEqual((await stores({ status: 'active' })).map((r) => r.ownerSub), ['ben']);
});

// ─── Installs nobody finishes ───────────────────────────────────────────────

const old = { createdAt: new Date(Date.now() - 2 * 3600e3) };

test('an unfinished install is removed from Shopify, by decline and by the sweep', async () => {
    const entry = await openAppUrl();
    const back = await approve(entry.location.searchParams.get('state'));
    assert.equal((await decline(ben, back)).status, 200);
    assert.equal(ops('uninstall').length, 1);
    assert.equal((await stores()).length, 0);

    await store.seed('shopify_connections', connection(null, SHOP, { status: 'pending', claimTokenHash: 'h', ...old }));
    await cleanup.runSweep();
    assert.equal(ops('uninstall').length, 2);
    assert.equal((await stores()).length, 0);
});

for (const status of ['active', 'error']) {
    test(`an unfinished install never uninstalls the app of a linked store (${status})`, async () => {
        const entry = await openAppUrl();
        const back = await approve(entry.location.searchParams.get('state'));
        await store.seed('shopify_connections', connection('ana', SHOP, { status }));
        await decline(ben, back);
        await store.seed('shopify_connections', connection(null, SHOP, { status: 'pending', claimTokenHash: 'h', ...old }));
        await cleanup.runSweep();
        assert.deepEqual(ops('uninstall'), []);
        assert.deepEqual((await stores()).map((r) => [r.ownerSub, r.status]), [['ana', status]]);
    });
}

// ─── More than one app in the same shop ─────────────────────────────────────

const OWN_APP = { authMethod: 'custom_oauth', appClientId: 'own-app', appClientSecretEnc: encryptToken('own-secret') };
const PASTED = { authMethod: 'custom_app', refreshTokenEnc: null, tokenExpiresAt: null };
const EXPIRED = { tokenExpiresAt: new Date(Date.now() - 1000) };
const waiting = (shop, token, extra = {}) => connection(null, shop, { status: 'pending', claimTokenHash: hashClaimToken(token), ...old, ...extra });
const claimWith = (as, shop, claimToken) => api('POST', '/export/shopify/connection/claim', { as, body: { shop, claimToken } });

/** A webhook of the app that has `secret`, as Shopify sends it. */
function webhook(topic, secret = process.env.SHOPIFY_API_SECRET) {
    const body = { shop: SHOP };
    return api('POST', '/export/shopify/webhooks', {
        body,
        headers: { 'x-shopify-topic': topic, 'x-shopify-shop-domain': SHOP, 'x-shopify-hmac-sha256': createHmac('sha256', secret).update(JSON.stringify(body)).digest('base64') }
    });
}
const state = async () => (await stores()).map((r) => [r.ownerSub, r.status, Boolean(r.accessTokenEnc)]).sort();

test('a portal connect left open, then the store linked with a pasted token: the store stays linked', async () => {
    for (const end of ['sweep', 'decline']) {
        await t.reset();
        const back = await approve(await startInPortal(ana));
        assert.equal((await api('POST', '/export/shopify/connect-custom', { as: ana, body: { shop: SHOP, accessToken: 'shpat_x' } })).status, 200);
        if (end === 'decline') await decline(ana, back);
        else {
            await store.age('shopify_connections', { status: 'pending' }, old);
            await cleanup.runSweep();
        }
        assert.deepEqual(ops('uninstall'), [], end);
        assert.deepEqual(await state(), [['ana', 'active', true]], end);
    }
});

test('a portal connect left open, then the store linked with an own app: the store stays linked', async () => {
    await store.seed('shopify_connections', waiting(SHOP, 'x'), connection('ana', SHOP, OWN_APP));
    await cleanup.runSweep();
    assert.deepEqual(ops('uninstall'), []);
    assert.deepEqual(await state(), [['ana', 'active', true]]);
});

test('an uninstall ends the connections of that app only', async () => {
    const { authMethod, ...noMethod } = connection('dan', SHOP);
    const rows = [connection('ana', SHOP, PASTED), connection('ben', SHOP, OWN_APP), connection('cara', SHOP), noMethod,
        connection('eva', SHOP, { ...OWN_APP, appClientId: 'other-app', appClientSecretEnc: encryptToken('other-secret') })];
    const live = async () => (await stores({ status: 'active' })).map((r) => r.ownerSub).sort();

    await store.seed('shopify_connections', ...rows);
    assert.equal((await webhook('app/uninstalled')).status, 200);
    assert.deepEqual(await live(), ['ana', 'ben', 'eva'], 'the shared app, with a row that names no app');
    assert.ok((await stores({ status: 'uninstalled' })).every((r) => !r.accessTokenEnc));

    await t.reset();
    await store.seed('shopify_connections', ...rows);
    assert.equal((await webhook('app/uninstalled', 'own-secret')).status, 200);
    assert.deepEqual(await live(), ['ana', 'cara', 'dan', 'eva'], 'an own app');
    assert.equal((await webhook('app/uninstalled', 'unknown-secret')).status, 401);
});

test('the erase request of an app leaves the connections of another app', async () => {
    await store.seed('shopify_connections', connection('ana', SHOP, PASTED), connection('ben', SHOP, { status: 'uninstalled' }));
    assert.equal((await webhook('shop/redact')).status, 200);
    assert.deepEqual(await state(), [['ana', 'active', true]]);
});

test('disconnecting one of two connections keeps the app while the other one uses it', async () => {
    const id = await store.seed('shopify_connections', connection('ben', SHOP), connection('ana', SHOP));
    assert.equal((await api('DELETE', `/export/shopify/connection/${id}`, { as: ben })).status, 200);
    assert.deepEqual(ops('uninstall'), []);
    assert.deepEqual(await state(), [['ana', 'active', true]]);

    const last = (await stores())[0]._id.toString();
    assert.equal((await api('DELETE', `/export/shopify/connection/${last}`, { as: ana })).status, 200);
    assert.equal(ops('uninstall').length, 1, 'the last one removes the app');
});

test('disconnecting a store linked through another app removes that app', async () => {
    const id = await store.seed('shopify_connections', connection('ben', SHOP, OWN_APP), connection('ana', SHOP));
    assert.equal((await api('DELETE', `/export/shopify/connection/${id}`, { as: ben })).status, 200);
    assert.equal(ops('uninstall').length, 1);
    assert.deepEqual(await state(), [['ana', 'active', true]]);
});

test('a token that Shopify refuses ends its own connection only', async () => {
    const id = await store.seed('shopify_connections', connection('ben', SHOP), connection('ana', SHOP, PASTED));
    const post = axios.post;
    axios.post = async () => ({ status: 401, headers: {}, data: {} });
    try {
        const res = await api('GET', `/export/shopify/connection/${id}/detail`, { as: ben });
        assert.equal(res.body.uninstalled, true, res.text);
    } finally {
        axios.post = post;
    }
    assert.deepEqual(await state(), [['ana', 'active', true], ['ben', 'uninstalled', false]]);
});

// ─── A claim at the same moment ─────────────────────────────────────────────

test('a store claimed while the clean-up is busy with another one stays linked', async () => {
    const other = 'first-shop.myshopify.com';
    await store.seed('shopify_connections', waiting(other, 'one'), waiting(SHOP, 'two'));
    let claimed;
    during.call = async (op, shop) => { if (op === 'uninstall' && shop === other) claimed = await claimWith(ana, SHOP, 'two'); };
    await cleanup.runSweep();
    assert.equal(claimed.status, 200);
    assert.deepEqual(ops('uninstall').map((s) => s.shop), [other]);
    assert.deepEqual(await state(), [['ana', 'active', true]]);
});

for (const end of ['sweep', 'decline']) {
    test(`a claim while the ${end} waits for Shopify is refused, or keeps the store`, async () => {
        for (const step of ['refresh', 'uninstall']) {
            await t.reset();
            await store.seed('shopify_connections', waiting(SHOP, 'x', EXPIRED));
            let claimed;
            during.call = async (op) => { if (op === step) claimed = await claimWith(ana, SHOP, 'x'); };
            if (end === 'sweep') await cleanup.runSweep();
            else await api('POST', '/export/shopify/connection/decline', { as: ben, body: { shop: SHOP, claimToken: 'x' } });
            const linked = (await stores({ status: 'active' })).length === 1;
            assert.equal(claimed.status === 200, linked, step);
            assert.equal(linked && ops('uninstall').length > 0, false, step);
        }
    });
}

test('an install started again while the clean-up runs is kept', async () => {
    const other = 'first-shop.myshopify.com';
    await store.seed('shopify_connections', waiting(other, 'one'), waiting(SHOP, 'two'));
    let back;
    during.call = async (op, shop) => { if (op === 'uninstall' && shop === other) back = await approve(await startInPortal(ana)); };
    await cleanup.runSweep();
    assert.equal((await claim(ana, back)).status, 200);
    assert.deepEqual(ops('uninstall').map((s) => s.shop), [other]);
});

for (const [label, before] of [['new accounts', []], ['accounts that had the store before', ['ana', 'ben']], ['one of them had the store before', ['ben']]]) {
    test(`two accounts claim the same link at once, one gets the store: ${label}`, async () => {
        await store.seed('shopify_connections', waiting(SHOP, 'x', { createdAt: new Date() }), ...before.map((sub) => connection(sub, SHOP, { status: 'uninstalled' })));
        const answers = await Promise.all([claimWith(ana, SHOP, 'x'), claimWith(ben, SHOP, 'x')]);
        const [active, ...more] = await stores({ status: 'active' });
        assert.equal(more.length, 0);
        const winner = active.ownerSub === 'ana' ? 0 : 1;
        assert.equal(answers[winner].status, 200);
        const lost = answers[1 - winner];
        assert.ok([404, 409].includes(lost.status), lost.text);
        assert.match(lost.body.error, /already used or has expired|already connected to another/);

        const late = await claimWith([ana, ben][1 - winner], SHOP, 'x');
        assert.deepEqual([late.status, late.body.code], [409, 'STORE_IN_USE']);
    });
}
