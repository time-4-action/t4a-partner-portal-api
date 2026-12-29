const postgres = require('postgres');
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

module.exports = { sql, lock, applyMigrations, migrate, ping, close };
