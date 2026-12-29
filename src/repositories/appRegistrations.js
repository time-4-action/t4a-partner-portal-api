/** App credentials between "connect" and the return from Shopify. They expire after an hour. */
const { sql } = require('../db');
const { shopify_app_registrations: table } = require('../db/tables');

const expired = () => sql`created_at < now() - interval '1 hour'`;

/** An expired registration no longer counts, whether or not it was deleted yet. */
const findById = (id) => table.findOne(sql`id = ${String(id).toLowerCase()} AND ${expired()} IS NOT TRUE`);
const remove = (id) => table.remove(sql`id = ${String(id).toLowerCase()}`);
const removeExpired = async () => (await table.remove(expired())).length;

module.exports = { insert: table.insert, findById, remove, removeExpired };
