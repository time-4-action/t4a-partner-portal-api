/** History of catalogue refreshes from PNV. */
const { collection } = require('./database');

const col = () => collection('pnv_sync_runs');

const insert = (doc) => col().insertOne({ ...doc });
const listRecent = (limit) => col().find({}).sort({ startedAt: -1 }).limit(limit).toArray();

module.exports = { insert, listRecent };
