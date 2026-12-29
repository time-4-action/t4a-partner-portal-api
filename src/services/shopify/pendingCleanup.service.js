const connectionService = require('./shopifyConnection.service');
const tokenService = require('./shopifyToken.service');
const shopifyApi = require('./shopifyApi.service');
const { getDb } = require('../db/mongo.service');

// Last-sweep metadata lives in the shared scheduler_state collection so the admin "Catalogue Sync"
// page can show when this best-effort sweep last ran (it keeps no other state).
const STATE_COLLECTION = 'scheduler_state';
const STATE_ID = 'shopify-pending-cleanup';

/** Records the latest sweep outcome (best-effort — a failed write never affects the sweep). */
async function recordSweep(removed) {
    try {
        await getDb().collection(STATE_COLLECTION).updateOne(
            { _id: STATE_ID },
            { $set: { lastSweepAt: new Date(), lastRemoved: removed, intervalMs: SWEEP_INTERVAL_MS, pendingTtlMs: PENDING_TTL_MS } },
            { upsert: true }
        );
    } catch (err) {
        console.error('[shopify-cleanup] recordSweep failed:', err.message);
    }
}

/**
 * Periodic cleanup of abandoned PENDING Shopify connections.
 *
 * A Shopify-initiated install creates a `pending` connection (we hold the access token) until an
 * approved partner signs in and claims it, or a non-approved user declines it. A merchant who
 * installs but never signs into the portal (e.g. only uses the request-access form) would otherwise
 * leave us holding a Shopify token for an unbound store indefinitely. This sweep self-uninstalls +
 * deletes any pending connection older than PENDING_TTL_MS, so no token outlives its usefulness.
 *
 * Deliberately lightweight: a ~10-min interval, no cron/claim-lock — the operations are idempotent
 * and best-effort, so a double-run across instances is harmless (a second uninstall 401s; a second
 * delete is a no-op). Contrast the PNV/Own-Sources schedulers, which need exactly-once slot claims.
 */

const SWEEP_INTERVAL_MS = 10 * 60 * 1000;
const PENDING_TTL_MS = 60 * 60 * 1000; // a pending install older than this was abandoned

let timer = null;

/**
 * Removes a pending connection and uninstalls its app from the shop. Does nothing when the row was
 * claimed or replaced since it was read. The app stays when the shop is linked to an account in any
 * way, also through another app. The row goes first: from then on it cannot be claimed any more, so
 * no store is linked with a token that is about to end. The uninstall is best-effort, the token may
 * already be invalid (manual uninstall).
 * @param {Object} pending - raw pending row
 * @returns {Promise<boolean>} true when the row was removed
 */
async function removePending(pending) {
    const removed = await connectionService.takePendingConnection(pending);
    if (!removed) return false;
    try {
        const token = await tokenService.getTokenOfRemoved(removed);
        if (!(await connectionService.findLinkedByShop(removed.shopDomain)).length) {
            await shopifyApi.uninstallApp(removed.shopDomain, token);
        }
    } catch (err) {
        console.warn(`[shopify-cleanup] uninstall failed for ${removed.shopDomain} (continuing):`, err.code || err.message);
    }
    return true;
}

/** Uninstalls + deletes every pending connection older than the TTL. Best-effort per connection. */
async function runSweep() {
    const cutoff = new Date(Date.now() - PENDING_TTL_MS);
    let stale;
    try {
        stale = await connectionService.findStalePending(cutoff);
    } catch (err) {
        console.error('[shopify-cleanup] could not list stale pending connections:', err.message);
        return { swept: 0 };
    }
    if (!stale.length) {
        await recordSweep(0);
        return { swept: 0 };
    }

    let swept = 0;
    for (const conn of stale) {
        try {
            if (await removePending(conn)) swept++;
        } catch (err) {
            console.error(`[shopify-cleanup] delete failed for ${conn.shopDomain}:`, err.message);
        }
    }
    if (swept) console.log(`[shopify-cleanup] swept ${swept} abandoned pending connection(s).`);
    await recordSweep(swept);
    return { swept };
}

/** Starts the sweep (called once from index.js after the DB connects). */
function start() {
    if (timer) return;
    timer = setInterval(() => {
        runSweep().catch((err) => console.error('[shopify-cleanup] sweep error:', err.message));
    }, SWEEP_INTERVAL_MS);
    if (timer.unref) timer.unref(); // don't keep the process alive for the timer alone
    console.log(`[shopify-cleanup] started (sweep every ${SWEEP_INTERVAL_MS / 60000} min, pending TTL ${PENDING_TTL_MS / 60000} min).`);
    // Run once shortly after boot so a long downtime doesn't leave stale rows until the first tick.
    runSweep().catch(() => {});
}

/** Stops the sweep (tests / graceful shutdown). */
function stop() {
    if (timer) { clearInterval(timer); timer = null; }
}

module.exports = { start, stop, runSweep, removePending, STATE_ID, SWEEP_INTERVAL_MS, PENDING_TTL_MS };
