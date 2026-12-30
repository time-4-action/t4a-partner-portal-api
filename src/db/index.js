const postgres = require('postgres').default;
const { MIGRATIONS } = require('./migrations');
const { cleanText } = require('./document');

// One pool per process. The database role allows 30 connections; 8 leaves room for the old and the
// new container during a deploy and for a manual psql session.
const POOL_SIZE = 8;

// Ends a statement that takes far longer than any the service needs, so it cannot hold a connection.
// Waiting for a lock counts too. Migrations, the one-time copy and the record of a push are exempt.
const STATEMENT_TIMEOUT_MS = 30_000;
function statementTimeout() {
    const own = Number.parseInt(process.env.DATABASE_STATEMENT_TIMEOUT_MS, 10);
    return own >= 0 ? own : STATEMENT_TIMEOUT_MS;
}

// How long a call waits for a database that is away before it fails, as the MongoDB driver did.
const WAIT_MS = 30_000;
function waitTime() {
    const own = Number.parseInt(process.env.DATABASE_WAIT_MS, 10);
    return own >= 0 ? own : WAIT_MS;
}
/** What must not get lost waits this many times longer: ten minutes. */
const KEEP_FACTOR = 20;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

let pool;

function getPool() {
    if (pool) return pool;
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL must be set in environment variables.');
    pool = postgres(url, {
        max: POOL_SIZE,
        idle_timeout: 60,
        connect_timeout: 10,
        // The driver's own wait grows to 20 seconds, and it refuses every query until its next attempt.
        backoff: (attempt) => Math.min(3 ** attempt / 100, 1),
        connection: { TimeZone: 'UTC', statement_timeout: statementTimeout() },
        onnotice: () => {},
        transform: { undefined: null },
        types: { string: { to: 25, from: null, serialize: cleanText } }
    });
    return pool;
}

/** The query tag. Values are always sent as parameters; fragments and `sql(name)` can be nested. */
const sql = (first, ...rest) => getPool()(first, ...rest);

/**
 * Node's and the driver's codes for a connection that is gone or cannot be made; a stopped container also
 * loses its name and its address. The server's own codes are class 08 and 57P01 to 57P03.
 */
const LOST = new Set([
    'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECT_TIMEOUT', 'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE',
    'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EHOSTUNREACH', 'EHOSTDOWN', 'ENETUNREACH', 'ENETDOWN'
]);
const isConnectionLost = (error) => LOST.has(error?.code) || /^(08...|57P0[123])$/.test(error?.code);

/** The database did not do its work: the connection was lost or the statement was ended for taking too long. */
const isDatabaseFailure = (error) => isConnectionLost(error) || error?.code === '57014';

/** Runs it again for as long as the connection is lost and the time is not over. Safe for reads; a write goes through `sql.begin`. */
async function retryRead(run, waitMs = waitTime()) {
    const end = Date.now() + waitMs;
    for (let pause = 50; ; pause = Math.min(pause * 2, 1000)) {
        try {
            return await run();
        } catch (error) {
            if (!isConnectionLost(error) || Date.now() + pause > end) throw error;
            await sleep(pause);
        }
    }
}

/** Whether a transaction was committed. One the server still holds open, because it did not notice the loss, is ended first. */
const isCommitted = (xid, waitMs) => retryRead(async () => {
    for (;;) {
        const [{ status }] = await getPool()`SELECT pg_xact_status(${xid}::text::xid8) AS status`;
        if (status !== 'in progress') return status === 'committed';
        await getPool()`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE backend_xid = ${xid}::text::xid8::xid`;
        await sleep(50);
    }
}, waitMs);

/**
 * Runs a transaction. Waits for a database that is away and then runs it again, so `run` must do nothing
 * but database work. It is stored exactly once: when the answer to the COMMIT is lost, the server is asked
 * whether it went through.
 * @template T
 * @param {(tx: Function) => Promise<T>} run
 * @returns {Promise<T>}
 */
sql.begin = (run, { waitMs = waitTime() } = {}) => retryRead(async () => {
    let xid;
    let result;
    let done = false;
    try {
        await getPool().begin(async (tx) => {
            [{ xid }] = await tx`SELECT pg_current_xact_id()::text AS xid`;
            result = await run(tx);
            done = true;
        });
    } catch (error) {
        if (!done || !isConnectionLost(error) || !await isCommitted(xid, waitMs)) throw error;
    }
    return result;
}, waitMs);

/** For what cannot be made again, such as a renewed token or the outcome of a push: tries for ten minutes. */
const keepTrying = (run) => retryRead(run, waitTime() * KEEP_FACTOR);

/** Serialises work on one subject across all processes, until the transaction ends. */
const lock = (tx, subject) => tx`SELECT pg_advisory_xact_lock(hashtextextended(${`t4a-portal:${subject}`}, 0))`;

/** Lets the statements of one transaction take as long as they need. */
const withoutTimeLimit = (tx) => tx`SET LOCAL statement_timeout = 0`;

/** Applies pending migrations inside the given transaction. */
async function applyMigrations(tx) {
    await withoutTimeLimit(tx);
    await tx`SELECT pg_advisory_xact_lock(hashtext('t4a-portal-migrate'))`;
    await tx`CREATE TABLE IF NOT EXISTS schema_migrations (
        version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`;
    const [{ version }] = await tx`SELECT coalesce(max(version), 0)::int AS version FROM schema_migrations`;
    for (let i = version; i < MIGRATIONS.length; i++) {
        await tx.unsafe(MIGRATIONS[i]);
        await tx`INSERT INTO schema_migrations (version) VALUES (${i + 1})`;
    }
}

/** Safe with several processes starting at once. */
const migrate = () => sql.begin(applyMigrations);

/**
 * Stops the start on a database that did not get the service's data. The service would look healthy
 * on an empty one, and its schedulers would work on live stores without knowing what is in them.
 * `copy_finished` is written by scripts/mongo-migration/copy.js in the same transaction as the data.
 * Only a new database may start without it, and never while MONGO_URI says there is data to bring over.
 */
async function assertHasData() {
    const [{ copied }] = await retryRead(() => sql`SELECT to_regclass('copy_finished') IS NOT NULL AS copied`);
    if (copied || (process.env.ALLOW_EMPTY_DATABASE === 'on' && !process.env.MONGO_URI)) return;
    throw new Error('This database has no finished copy of the data, so the service does not start. Run scripts/mongo-migration/copy.js first, '
        + 'or check DATABASE_URL. For a new, empty database set ALLOW_EMPTY_DATABASE=on and leave MONGO_URI unset.');
}

const ping = () => sql`SELECT 1`;

async function close() {
    const open = pool;
    pool = undefined;
    await open?.end({ timeout: 5 });
}

module.exports = { POOL_SIZE, sql, retryRead, keepTrying, sleep, isConnectionLost, isDatabaseFailure, lock, withoutTimeLimit, applyMigrations, migrate, assertHasData, ping, close };
