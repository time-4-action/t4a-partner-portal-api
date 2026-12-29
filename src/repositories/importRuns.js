/** History of own source imports. */
const { sql } = require('../db');
const { external_import_runs: table } = require('../db/tables');

const newestFirst = () => sql`finished_at DESC NULLS LAST, seq`;

const listByFeed = (feedId, limit) => table.find(sql`feed_id = ${feedId}`, { order: newestFirst(), limit });
const listRecent = (limit) => table.find(sql`true`, { order: newestFirst(), limit });

module.exports = { insert: table.insert, listByFeed, listRecent };
