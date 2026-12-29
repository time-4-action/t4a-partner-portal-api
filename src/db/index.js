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
sql.begin = (run) => getPool().begin(run);

/** Node's and the driver's codes for a connection that is gone; the server's own are class 08 and 57P01 to 57P03. */
const LOST = new Set(['CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE']);
const isConnectionLost = (error) => LOST.has(error?.code) || /^(08...|57P0[123])$/.test(error?.code);

/** The database did not do its work: the connection was lost or the statement was ended for taking too long. */
const isDatabaseFailure = (error) => isConnectionLost(error) || error?.code === '57014';

/**
 * Runs a read again when the connection was lost, for about two seconds in all. Only for reads: a write
 * whose answer got lost may already be stored.
 */
async function retryRead(run) {
    for (const wait of [100, 300, 600, 1000]) {
        try {
            return await run();
        } catch (error) {
            if (!isConnectionLost(error)) throw error;
            await new Promise((resolve) => { setTimeout(resolve, wait); });
        }
    }
    return run();
}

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
    const [{ copied }] = await sql`SELECT to_regclass('copy_finished') IS NOT NULL AS copied`;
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

module.exports = { POOL_SIZE, sql, retryRead, isConnectionLost, isDatabaseFailure, lock, withoutTimeLimit, applyMigrations, migrate, assertHasData, ping, close };
