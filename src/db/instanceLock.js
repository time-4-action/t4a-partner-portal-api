const { randomBytes } = require('node:crypto');
const postgres = require('postgres').default;
const { isConnectionLost, sleep } = require('./index');

/**
 * Only one running service per database. Two of them would run the same schedules and create every
 * product twice, because a starting service takes over the locks and closes the runs of the one before.
 *
 * The lock belongs to a connection that stays open, so it is free as soon as the service ends, however
 * it ends. A second service waits for it before it does anything.
 */
const NAME = `t4a-portal ${randomBytes(6).toString('hex')}`;
/** After an outage the service that had the lock gets this much time to take it again before a waiting one tries. */
const HEAD_START_MS = 5_000;
/** A waiting service that got the lock lets the one before end first, so the two never work at the same time. */
const HANDOVER_MS = 5_000;

let client;
let held = false;
/** The connection was lost, perhaps between two attempts, where only `onclose` notices. */
let outage = false;

/** Tries once. A connection of this process that the server has not given up yet is ended first. */
async function tryLock() {
    await client`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = ${NAME} AND pid <> pg_backend_pid()`;
    [{ held }] = await client`SELECT pg_try_advisory_lock(hashtextextended('t4a-portal:service', 0)) AS held`;
    return held;
}

/** The connection is gone, and the lock with it. */
async function takeAgain() {
    for (let refused = 0; refused < 20;) {
        try {
            if (await tryLock()) return;
            refused += 1;
        } catch (error) {
            if (!isConnectionLost(error)) console.error('[db] service lock:', error.message);
        }
        await sleep(100);
    }
    console.error('[db] another instance of the service took over this database; this one stops.');
    process.exit(1);
}

/** Resolves once this process is the only service on the database. */
async function takeInstanceLock() {
    client = postgres(process.env.DATABASE_URL, {
        max: 1, idle_timeout: 0, max_lifetime: null, connect_timeout: 10, backoff: () => 0.1,
        connection: { application_name: NAME }, onnotice: () => {},
        onclose: () => {
            outage = true;
            if (!held) return;
            held = false;
            takeAgain();
        }
    });
    let waiting = false;
    for (;;) {
        try {
            if (outage) {
                outage = false;
                await client`SELECT 1`;
                await sleep(HEAD_START_MS);
                if (outage) continue;
            }
            if (await tryLock()) {
                // The one before may only have lost this connection. It tries for two seconds and then ends.
                if (waiting) await sleep(HANDOVER_MS);
                if (held) return;
                continue;
            }
            if (!waiting) console.log('[db] another instance of the service is running on this database; waiting until it stops.');
            waiting = true;
        } catch (error) {
            if (!isConnectionLost(error)) throw error;
            outage = true;
        }
        await sleep(500);
    }
}

module.exports = { takeInstanceLock };
