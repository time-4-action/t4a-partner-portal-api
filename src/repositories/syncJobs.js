/** Runs of the Shopify push (`shopify_sync_jobs`). */
const { sql } = require('../db');
const { json } = require('../db/table');
const { shopify_sync_jobs: table } = require('../db/tables');

const idOf = (id) => String(id).toLowerCase();
const newestFirst = () => sql`started_at DESC NULLS LAST, seq`;

const insert = (doc) => table.insert({ ...doc, connectionId: idOf(doc.connectionId) });
const update = (id, fields) => table.updateCount(sql`id = ${idOf(id)}`, fields);

/** Newest first. */
const listByConnections = (connectionIds, limit) => table.find(
    sql`connection_id = ANY(${connectionIds.map(idOf)}::text[])`, { order: newestFirst(), limit }
);

/** Runs that covered the source: started for it, reporting on it, or older runs of the whole store. */
const listByScope = (connectionId, scopeId, limit) => table.find(sql`connection_id = ${idOf(connectionId)} AND (
    doc -> 'scopeIds' @> ${json(scopeId)} OR doc -> 'scopes' @> ${json([{ id: scopeId }])}
    OR (doc ->> 'scopeIds' IS NULL AND NOT jsonb_path_exists(doc, '$.scopes[*].id'))
)`, { order: newestFirst(), limit });

/** Closes runs still marked running, of one connection or of all. @returns {Promise<number>} runs closed */
function failRunning(error, connectionId) {
    const now = new Date();
    return table.updateCount(
        sql`status = 'running' ${connectionId ? sql`AND connection_id = ${idOf(connectionId)}` : sql``}`,
        { status: 'failed', error, finishedAt: now, updatedAt: now }
    );
}

const removeByConnection = (connectionId) => table.remove(sql`connection_id = ${idOf(connectionId)}`);

module.exports = { insert, update, findById: table.findById, listByConnections, listByScope, failRunning, removeByConnection };
