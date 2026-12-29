/** Runs of the Shopify push (`shopify_sync_jobs`). */
const { collection, oid } = require('./database');

const col = () => collection('shopify_sync_jobs');

async function insert(doc) {
    const { insertedId } = await col().insertOne({ ...doc, connectionId: oid(doc.connectionId) });
    return { ...doc, _id: insertedId };
}

const update = (id, fields) => col().updateOne({ _id: oid(id) }, { $set: fields });
const findById = (id) => col().findOne({ _id: oid(id) });

/** Newest first. */
const listByConnections = (connectionIds, limit) => col()
    .find({ connectionId: { $in: connectionIds.map(oid) } }).sort({ startedAt: -1 }).limit(limit).toArray();

/** Runs that covered the source: started for it, reporting on it, or older runs of the whole store. */
const listByScope = (connectionId, scopeId, limit) => col().find({
    connectionId: oid(connectionId),
    $or: [{ scopeIds: scopeId }, { 'scopes.id': scopeId }, { scopeIds: null, 'scopes.id': { $exists: false } }]
}).sort({ startedAt: -1 }).limit(limit).toArray();

/** Closes runs still marked running, of one connection or of all. @returns {Promise<number>} runs closed */
async function failRunning(error, connectionId) {
    const now = new Date();
    const res = await col().updateMany(
        { ...(connectionId ? { connectionId: oid(connectionId) } : {}), status: 'running' },
        { $set: { status: 'failed', error, finishedAt: now, updatedAt: now } }
    );
    return res.modifiedCount || 0;
}

const removeByConnection = (connectionId) => col().deleteMany({ connectionId: oid(connectionId) });

module.exports = { insert, update, findById, listByConnections, listByScope, failRunning, removeByConnection };
