/** Notes the admin portal keeps about a partner. */
const { sql } = require('../db');
const { partner_notes: table } = require('../db/tables');


const list = (ownerSub) => table.find(sql`owner_sub = ${ownerSub}`, { order: sql`created_at DESC NULLS LAST, seq` });
const remove = async (ownerSub, id) => (await table.remove(sql`id = ${String(id).toLowerCase()} AND owner_sub = ${ownerSub}`)).length > 0;

module.exports = { list, insert: table.insert, remove };
