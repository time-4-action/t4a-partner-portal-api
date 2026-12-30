/** History of catalogue refreshes from PNV. */
const { sql } = require('../db');
const { pnv_sync_runs: table } = require('../db/tables');

const listRecent = (limit) => table.find(sql`true`, { order: sql`started_at DESC NULLS LAST, seq`, limit });

module.exports = { insert: table.insert, listRecent };
