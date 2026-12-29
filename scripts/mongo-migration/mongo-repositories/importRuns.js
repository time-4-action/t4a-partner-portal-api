/** History of own source imports. */
const { collection } = require('./database');

const col = () => collection('external_import_runs');

const insert = (doc) => col().insertOne({ ...doc });
const listByFeed = (feedId, limit) => col().find({ feedId }).sort({ finishedAt: -1 }).limit(limit).toArray();
const listRecent = (limit) => col().find({}).sort({ finishedAt: -1 }).limit(limit).toArray();

module.exports = { insert, listByFeed, listRecent };
