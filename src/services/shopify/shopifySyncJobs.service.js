const { syncJobs } = require('../../repositories');
const { isValidId } = require('../../utils/ids');

/**
 * The history of Shopify pushes (design §6/§8.6).
 *
 * One row = one **sync run** (a manual "Sync now", a connect-time push, or a future
 * triggered/scheduled run). A run-grained model is deliberate: a per-variant row per sync
 * would bloat the table (catalogue size × every run) with no upside — the per-variant
 * outcome that matters operationally is the *unmatched* report and the map state, both of
 * which live elsewhere. Each run carries its own counts and the unmatched/error lists from
 * that run, which is exactly what the partner UI's "Sync activity" + "Needs attention"
 * panels render.
 */

const EMPTY_COUNTS = { inScope: 0, matched: 0, pushed: 0, unmatched: 0, failed: 0, pricesPushed: 0, compareAtPushed: 0, salesLeft: 0, contentPushed: 0, optionsRenamed: 0, optionValuesFixed: 0, imagesPushed: 0, variantImagesLinked: 0, publishedProducts: 0, createdProducts: 0, createdForReview: 0, createdVariants: 0, locationsActivated: 0 };

/**
 * Opens a run in `running` state. Returned immediately to the controller so the HTTP
 * response can hand the UI a job id to poll while the push proceeds in the background.
 *
 * @param {string} connectionId
 * @param {string} shopDomain
 * @param {{ type?: string, trigger?: string }} [opts]
 * @returns {Promise<Object>} the inserted job document
 */
async function startRun(connectionId, shopDomain, { type = 'inventory', trigger = 'manual', scopeIds = null } = {}) {
    const now = new Date();
    const doc = {
        connectionId,
        shopDomain,
        type,
        trigger,
        // The scope ids this run was asked to cover (null = every enabled scope). Recorded at start,
        // so a run that is still going can be attributed to a source before `scopes[]` is written.
        scopeIds: Array.isArray(scopeIds) ? scopeIds : null,
        status: 'running',
        attempts: 1,
        counts: { ...EMPTY_COUNTS },
        unmatched: [],
        errors: [],
        error: null,
        startedAt: now,
        finishedAt: null,
        createdAt: now,
        updatedAt: now
    };
    return syncJobs.insert(doc);
}

/**
 * Closes a run. `status` is 'done' on a clean push, 'partial' when some items were
 * unmatched/failed, or 'failed' when the run aborted before pushing.
 *
 * @param {string} jobId
 * @param {{ status:string, counts?:Object, unmatched?:Array, errors?:Array, error?:string|null }} result
 */
async function finishRun(jobId, { status, counts, unmatched, errors, scopes, error }) {
    const now = new Date();
    await syncJobs.update(jobId, {
        status,
        counts: { ...EMPTY_COUNTS, ...(counts || {}) },
        unmatched: unmatched || [],
        errors: errors || [],
        // What ran where: [{ type, source, locationId, ownership, products }] per scope.
        scopes: scopes || [],
        error: error || null,
        finishedAt: now,
        updatedAt: now
    });
}

/**
 * Returns the most recent runs for a connection, newest first.
 * @param {string} connectionId
 * @param {number} [limit]
 * @returns {Promise<Object[]>}
 */
async function listRecentRuns(connectionId, limit = 20) {
    return syncJobs.listByConnections([connectionId], limit);
}

/**
 * The most recent runs that covered one scope, newest first: a run asked for that scope
 * (`scopeIds`), a run whose per-scope summary names it, or a legacy whole-connection run that
 * predates scope ids (`scopeIds` null and no summary ids — it ran every scope there was).
 * @param {string} connectionId
 * @param {string} scopeId
 * @param {number} [limit]
 */
async function listRunsForScope(connectionId, scopeId, limit = 20) {
    return syncJobs.listByScope(connectionId, scopeId, limit);
}

/** One run by id, or null. The caller checks it belongs to the connection it is asking for. */
async function getRun(jobId) {
    return isValidId(jobId) ? syncJobs.findById(jobId) : null;
}

/**
 * The latest run for a connection, or null. Source of the live "Needs attention" report.
 * @param {string} connectionId
 * @returns {Promise<Object|null>}
 */
async function getLatestRun(connectionId) {
    const [run] = await syncJobs.listByConnections([connectionId], 1);
    return run || null;
}

/**
 * Marks any still-`running` runs for a connection as failed. Called at startup-adjacent
 * points / before a new run so a process crash mid-sync can't leave a zombie "running" row
 * spinning in the UI forever.
 * @param {string} connectionId
 */
async function failStaleRuns(connectionId) {
    await syncJobs.failRunning('Interrupted — superseded by a new run', connectionId);
}

/**
 * Marks EVERY still-`running` run failed, for every connection — called once at startup.
 * Runs execute in-process (`shopifyQueue.runExclusive`) and a single API instance is assumed,
 * so a run that is `running` when the process starts was killed with the previous one: a
 * deploy or a crash mid-sync. Without this the run stays `running` until the next run of that
 * store happens to start, and every client watching it (the portal UI, Recharge Hub's Sources
 * pages, which disable "Run now" while a run is going) waits for ever.
 * @returns {Promise<number>} runs marked
 */
async function failInterruptedRuns() {
    return syncJobs.failRunning('Interrupted — the portal restarted during this run. Run it again.');
}

/**
 * Removes every sync-run record for a connection. Called on portal disconnect and on the
 * `shop/redact` GDPR webhook so no run history (shop domain, SKU lists) outlives the
 * connection it belongs to.
 * @param {string} connectionId
 */
async function deleteForConnection(connectionId) {
    await syncJobs.removeByConnection(connectionId);
}

module.exports = {
    EMPTY_COUNTS,
    startRun,
    finishRun,
    listRecentRuns,
    listRunsForScope,
    getRun,
    getLatestRun,
    failStaleRuns,
    failInterruptedRuns,
    deleteForConnection
};
