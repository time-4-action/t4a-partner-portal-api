const { activity } = require('../repositories');

/**
 * Partner activity instrumentation.
 *
 * Writes a unified, append-only event stream (`activity_log`) plus a small
 * per-partner rollup (`partner_activity`) that the admin Partners section reads
 * back through the `/api/admin/partners/*` surface. Every write here is
 * fire-and-forget — instrumentation must never break the request it observes,
 * so failures are swallowed and logged (same posture as the legacy
 * analytics.service.js stub).
 */


/** Allowed event types — keep in sync with the admin "most interacted with" UI. */
const EVENT_TYPES = Object.freeze([
    'login',
    'export_download',
    'shopify_connect',
    'shopify_sync_now',
    'feed_add',
    'feed_test',
    'feed_import',
    'product_view',
    'config_change'
]);

// A login row is only written when the partner has been idle longer than this,
// so a busy session produces one "login" event rather than one per request.
const LOGIN_GAP_MS = 30 * 60 * 1000;

/**
 * Append one activity event. Never throws into the caller.
 * @param {string} eventType one of EVENT_TYPES
 * @param {{ ownerSub:string, email?:string, resourceType?:string, resourceId?:string, metadata?:object }} ctx
 */
async function recordActivity(eventType, { ownerSub, email = null, resourceType = null, resourceId = null, metadata = {} } = {}) {
    if (!ownerSub) return; // anonymous / api-key-without-owner traffic is not attributed
    try {
        await activity.insert({
            ownerSub,
            email,
            eventType,
            resourceType,
            resourceId: resourceId != null ? String(resourceId) : null,
            metadata,
            timestamp: new Date()
        });
    } catch (err) {
        console.error('[activity] recordActivity failed:', err.message);
    }
}

/**
 * Bump a partner's last-active timestamp on every authenticated request, and
 * emit a `login` event when they return after being idle (see LOGIN_GAP_MS).
 * Fire-and-forget; never throws.
 * @param {string} ownerSub Auth0 sub
 * @param {string} [email]
 */
async function touchLastActive(ownerSub, email = null) {
    if (!ownerSub) return;
    try {
        if (await activity.touch(ownerSub, email, LOGIN_GAP_MS)) {
            await recordActivity('login', { ownerSub, email });
        }
    } catch (err) {
        console.error('[activity] touchLastActive failed:', err.message);
    }
}

/** The email a partner last signed in with, or null. */
async function getPartnerEmail(ownerSub) {
    return (await activity.findPartner(ownerSub))?.email || null;
}

module.exports = {
    EVENT_TYPES,
    recordActivity,
    touchLastActive,
    getPartnerEmail
};
