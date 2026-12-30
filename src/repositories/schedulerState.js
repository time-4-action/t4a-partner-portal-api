/** One row per background job: when it runs next and who holds its lock. */
const { sql } = require('../db');
const { json, withFields } = require('../db/table');
const { scheduler_state: table } = require('../db/tables');


const find = (id) => table.findOne(sql`id = ${id}`);

/** Changes the given fields; creates the row when there is none, with `defaults` only then. */
const save = async (id, fields, defaults) => {
    await sql.begin((tx) => tx`
        INSERT INTO scheduler_state AS s (id, doc) VALUES (${id}, ${json({ ...defaults, ...fields })})
        ON CONFLICT (id) DO UPDATE SET doc = ${withFields(sql`s.doc`, fields)}`);
};
const update = (id, fields) => table.updateCount(sql`id = ${id}`, fields);

/** @returns {Promise<boolean>} whether a lock was held */
const releaseLock = async (id) => await table.updateCount(
    sql`id = ${id} AND running_by IS NOT NULL`, { lockedUntil: null, runningBy: null }
) > 0;

const take = async (where, now, lockedUntil, runningBy) => await table.updateCount(
    sql`${where} AND (locked_until IS NULL OR locked_until <= ${now})`, { lockedUntil, runningBy, lastStartedAt: now }
) > 0;

/** Takes the lock when the slot is due and free. Exactly one of any number of callers wins. */
const claimDue = (id, now, lockedUntil, runningBy) => take(sql`id = ${id} AND next_run_at <= ${now}`, now, lockedUntil, runningBy);

/** Takes the lock when it is free, due or not. The row must exist. */
const claimNow = (id, now, lockedUntil, runningBy) => take(sql`id = ${id}`, now, lockedUntil, runningBy);

/** Creates the row with these fields unless it exists. */
const ensure = async (id, defaults) => {
    await sql.begin((tx) => tx`INSERT INTO scheduler_state (id, doc) VALUES (${id}, ${json(defaults)}) ON CONFLICT (id) DO NOTHING`);
};

module.exports = { find, save, update, releaseLock, claimDue, claimNow, ensure };
