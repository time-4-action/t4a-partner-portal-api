const { database } = require('../../repositories');
const connectionService = require('./shopifyConnection.service');
const shopifyApi = require('./shopifyApi.service');
const { decryptToken } = require('./crypto.service');

/**
 * Access-token validity for the Shopify data plane (expiring offline tokens, 2026-04).
 *
 * Shopify access tokens now expire after ~60 minutes and are renewed with a refresh token
 * (~90 days). {@link getValidAccessToken} returns a token guaranteed fresh for the next call:
 * it refreshes a few minutes ahead of expiry, persists the rotated pair, and serializes
 * refreshes per connection — obtaining a new token *retires the previous one*, so two
 * concurrent refreshes would invalidate each other.
 *
 * Connections still holding a legacy non-expiring token (no refresh token) can't be renewed —
 * Shopify rejects those outright — so this throws `REAUTH_REQUIRED`, which the UI turns into a
 * "reconnect your store" prompt.
 */

/** Refresh this many ms before the token's stated expiry, to avoid racing the clock. */
const REFRESH_SKEW_MS = 2 * 60 * 1000;

/** In-flight refresh per connection id, so concurrent callers share one refresh. */
const inflight = new Map();

/**
 * Renewed tokens the database does not have yet, by connection id. Shopify retired the stored pair when it
 * gave out this one, so losing it means the merchant has to reconnect the store. Until it is stored,
 * the service works with the one kept here.
 */
const unsaved = new Map();

/** Stores a renewed token; while the database is away it goes on in the background. */
async function save(id, renewed) {
    if (renewed.saving) return;
    renewed.saving = true;
    unsaved.set(id, renewed);
    const store = async () => {
        await connectionService.updateTokens(id, renewed.replaces, renewed.fields);
        if (unsaved.get(id) === renewed) unsaved.delete(id);
    };
    const over = () => { renewed.saving = false; };
    try {
        await store();
        over();
    } catch (error) {
        console.error(`[shopify] the renewed token of connection ${id} is not stored yet:`, error.message);
        if (!database.isDatabaseFailure(error)) { over(); throw error; }
        database.keepTrying(store).catch((e) => console.error(`[shopify] the renewed token of connection ${id} is still not stored:`, e.message)).finally(over);
    }
}

function reauth(message) {
    return Object.assign(new Error(message), { code: 'REAUTH_REQUIRED' });
}

/** The app credentials a connection refreshes with: its own app's, or undefined for the shared ones. */
function appCredentials(conn) {
    return conn.authMethod === 'custom_oauth' && conn.appClientId && conn.appClientSecretEnc
        ? { clientId: conn.appClientId, clientSecret: decryptToken(conn.appClientSecretEnc) }
        : undefined;
}

/**
 * A valid token of a pending row that was just removed from the database, for its last call to
 * Shopify. Nothing is stored.
 * @param {Object} conn - the removed raw row
 */
async function getTokenOfRemoved(conn) {
    if (new Date(conn.tokenExpiresAt).getTime() - Date.now() > REFRESH_SKEW_MS) return decryptToken(conn.accessTokenEnc);
    return (await shopifyApi.refreshAccessToken(conn.shopDomain, decryptToken(conn.refreshTokenEnc), appCredentials(conn))).access_token;
}

async function resolveToken(connectionId) {
    const conn = await connectionService.getConnectionWithToken(connectionId);
    if (!conn) throw Object.assign(new Error('Connection not found'), { code: 'NOT_FOUND' });
    if (!conn.accessTokenEnc) throw Object.assign(new Error('Connection is not active'), { code: 'NOT_ACTIVE' });

    // Custom-app (Prerelease / Route B) connections hold a merchant-supplied, non-expiring Admin
    // API token — there is no refresh token and nothing to renew, so return it directly. (A dead
    // custom token surfaces as a 401 at request time, handled by the caller like any revoked token.)
    if (conn.authMethod === 'custom_app') {
        return decryptToken(conn.accessTokenEnc);
    }

    // A pair renewed earlier but not stored yet counts, unless the store was connected again since.
    const id = String(conn._id);
    const earlier = unsaved.get(id);
    if (earlier?.replaces.includes(conn.refreshTokenEnc)) {
        Object.assign(conn, earlier.fields);
        await save(id, earlier);
    }

    const expiresAt = conn.tokenExpiresAt ? new Date(conn.tokenExpiresAt).getTime() : null;

    // Legacy non-expiring token (pre-expiring-offline migration) — unrenewable and now
    // rejected by the Admin API. The user must reconnect to mint a refreshable token.
    if (!conn.refreshTokenEnc || !expiresAt) {
        throw reauth('Your Shopify connection uses an outdated token. Reconnect your store to continue.');
    }

    // Still comfortably valid — use it as-is.
    if (expiresAt - Date.now() > REFRESH_SKEW_MS) {
        return decryptToken(conn.accessTokenEnc);
    }

    // Near/past expiry — refresh, persist, and return the new access token. A custom_oauth
    // (bring-your-own-app) connection must refresh with ITS OWN app credentials, not the shared ones.
    const creds = appCredentials(conn);
    let resp;
    try {
        resp = await shopifyApi.refreshAccessToken(conn.shopDomain, decryptToken(conn.refreshTokenEnc), creds);
    } catch (err) {
        // Refresh token expired/invalid → mark the connection and ask the user to reconnect.
        await connectionService.setStatus(conn._id, 'error');
        const detail = err.response?.status ? ` (${err.response.status})` : '';
        throw reauth(`Could not refresh Shopify access${detail}. Reconnect your store to continue.`);
    }
    await save(id, {
        replaces: [...(earlier?.replaces ?? []), conn.refreshTokenEnc],
        fields: connectionService.tokenFields({
            accessToken: resp.access_token,
            refreshToken: resp.refresh_token,
            expiresIn: resp.expires_in,
            refreshTokenExpiresIn: resp.refresh_token_expires_in
        })
    });
    return resp.access_token;
}

/**
 * Returns a currently-valid Admin API access token for a connection, refreshing it first if
 * it's within the skew window. Concurrent calls for the same connection share one refresh.
 *
 * @param {string} connectionId
 * @returns {Promise<string>} a fresh access token
 * @throws {Error} code `REAUTH_REQUIRED` (reconnect needed), `NOT_ACTIVE`, or `NOT_FOUND`
 */
function getValidAccessToken(connectionId) {
    const key = String(connectionId);
    const existing = inflight.get(key);
    if (existing) return existing;

    const run = resolveToken(connectionId).finally(() => {
        if (inflight.get(key) === run) inflight.delete(key);
    });
    inflight.set(key, run);
    return run;
}

module.exports = { getValidAccessToken, getTokenOfRemoved };
