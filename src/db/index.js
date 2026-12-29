const postgres = require('postgres').default;
const { MIGRATIONS } = require('./migrations');
const { cleanText } = require('./document');

// One pool per process. The database role allows 30 connections; 8 leaves room for the old and the
// new container during a deploy and for a manual psql session.
const POOL_SIZE = 8;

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
        connection: { TimeZone: 'UTC' },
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

/** Applies pending migrations inside the given transaction. */
async function applyMigrations(tx) {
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

const ping = () => sql`SELECT 1`;

async function close() {
    const open = pool;
    pool = undefined;
    await open?.end({ timeout: 5 });
}

module.exports = { POOL_SIZE, sql, retryRead, isConnectionLost, lock, applyMigrations, migrate, ping, close };
