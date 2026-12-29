/** One row per background job: when it runs next and who holds its lock. */
const { collection } = require('./database');

const col = () => collection('scheduler_state');
const unlocked = (now) => ({ $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }] });

const find = (id) => col().findOne({ _id: id });
/** Changes the given fields; creates the row when there is none, with `defaults` only then. */
const save = (id, fields, defaults) => col().updateOne({ _id: id }, { $set: fields, ...(defaults ? { $setOnInsert: defaults } : {}) }, { upsert: true });
const update = (id, fields) => col().updateOne({ _id: id }, { $set: fields });

/** @returns {Promise<boolean>} whether a lock was held */
async function releaseLock(id) {
    const res = await col().updateOne({ _id: id, runningBy: { $ne: null } }, { $set: { lockedUntil: null, runningBy: null } });
    return res.modifiedCount > 0;
}

/** Takes the lock when the slot is due and free. Exactly one of any number of callers wins. */
async function claimDue(id, now, lockedUntil, runningBy) {
    const before = await col().findOneAndUpdate(
        { _id: id, nextRunAt: { $ne: null, $lte: now }, ...unlocked(now) },
        { $set: { lockedUntil, runningBy, lastStartedAt: now } }
    );
    return before !== null;
}

/** Takes the lock when it is free, due or not. The row must exist. */
async function claimNow(id, now, lockedUntil, runningBy) {
    const claimed = await col().findOneAndUpdate({ _id: id, ...unlocked(now) }, { $set: { lockedUntil, runningBy, lastStartedAt: now } });
    return claimed !== null;
}

/** Creates the row with these fields unless it exists. */
const ensure = (id, defaults) => col().updateOne({ _id: id }, { $setOnInsert: defaults }, { upsert: true });

module.exports = { find, save, update, releaseLock, claimDue, claimNow, ensure };
