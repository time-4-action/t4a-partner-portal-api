/**
 * Connected Shopify stores (`shopify_connections`), one per owner and shop; a store waiting to be
 * claimed has no owner. Tokens are stored as the app encrypted them and pass through untouched.
 */
const { collection, oid } = require('./database');

const col = () => collection('shopify_connections');
const matched = (res) => res.matchedCount > 0;

const findById = (id) => col().findOne({ _id: oid(id) });
const findPending = (shopDomain, claimTokenHash) => col().findOne({ shopDomain, status: 'pending', claimTokenHash });
const listByShop = (shopDomain) => col().find({ shopDomain }).toArray();
const listPendingBefore = (cutoff) => col().find({ status: 'pending', createdAt: { $lt: cutoff } }).toArray();

/** The owner's store changed last, uninstalled ones aside. */
const findLatestByOwner = (ownerSub) => col().findOne({ ownerSub, status: { $ne: 'uninstalled' } }, { sort: { updatedAt: -1 } });
const findLatestActiveByShop = (shopDomain) => col().findOne({ shopDomain, status: 'active' }, { sort: { updatedAt: -1 } });
/** First installed first. */
const listByOwner = (ownerSub) => col().find({ ownerSub, status: { $ne: 'uninstalled' } }).sort({ installedAt: 1 }).toArray();

/** Active stores with a token and at least one source. @returns {Promise<Array<{_id, shopDomain}>>} */
const listSyncable = () => col().find({
    status: 'active',
    accessTokenEnc: { $ne: null },
    $or: [{ 'config.exportConfigId': { $ne: null } }, { 'config.scope.type': { $exists: true } }, { 'config.scopes.0': { $exists: true } }]
}, { projection: { _id: 1, shopDomain: 1 } }).toArray();

/** Active stores with a token that sell from the feed. @returns {Promise<Array<{_id, shopDomain}>>} */
const listSyncableByFeed = (feedId) => col().find({
    status: 'active',
    accessTokenEnc: { $ne: null },
    $or: [
        { 'config.scope.type': 'own_source', 'config.scope.feedId': feedId },
        { 'config.scopes': { $elemMatch: { type: 'own_source', feedId } } }
    ]
}, { projection: { _id: 1, shopDomain: 1 } }).toArray();

async function insert(doc) {
    const { insertedId } = await col().insertOne({ ...doc });
    return { ...doc, _id: insertedId };
}

/** `fields` may use dotted names (`config.scopes`). @returns {Promise<Object|null>} the changed document */
const update = (id, fields) => col().findOneAndUpdate({ _id: oid(id) }, { $set: fields }, { returnDocument: 'after' });

/** The one unclaimed row of the shop. @returns {Promise<Object>} */
const savePending = (shopDomain, fields, defaults) => col().findOneAndUpdate(
    { ownerSub: null, shopDomain }, { $set: fields, $setOnInsert: defaults }, { upsert: true, returnDocument: 'after' }
);

/** Gives an unclaimed row its owner. */
const claimPending = (id, fields) => col().findOneAndUpdate(
    { _id: oid(id), status: 'pending' }, { $set: fields, $unset: { claimTokenHash: '', startedBy: '' } }, { returnDocument: 'after' }
);

/** Moves the unclaimed row's access to a row the owner already has. */
async function mergePending(pendingId, ownedId, fields) {
    if (!await col().findOneAndDelete({ _id: oid(pendingId), status: 'pending' })) return null;
    return update(ownedId, fields);
}

async function markUninstalled(rowIds) {
    await col().updateMany({ _id: { $in: rowIds } }, { $set: { status: 'uninstalled', accessTokenEnc: null, refreshTokenEnc: null, updatedAt: new Date() } });
    return rowIds;
}

async function removeMany(rowIds) {
    await col().deleteMany({ _id: { $in: rowIds } });
    return rowIds;
}

/** Reads the shop's rows and lets `run` change them. MongoDB does not keep others out meanwhile. */
const withShop = async (shopDomain, run) => run(await listByShop(shopDomain), { insert, update, claimPending, mergePending, markUninstalled, removeMany });

const replaceTokens = (id, replaced, fields) => col().updateOne({ _id: oid(id), refreshTokenEnc: { $in: replaced } }, { $set: fields });

async function remove(id) {
    const res = await col().deleteOne({ _id: oid(id) });
    return res.deletedCount > 0;
}

/** Removes an unclaimed row, unless it was claimed or replaced meanwhile. */
const takePending = (id, claimTokenHash) => col().findOneAndDelete({ _id: oid(id), status: 'pending', claimTokenHash });

/** Takes the feed out of every store's sources. @returns {Promise<number>} changes made */
async function unlinkFeed(feedId) {
    const single = await col().updateMany(
        { 'config.scope.type': 'own_source', 'config.scope.feedId': feedId },
        { $set: { 'config.scope': null, updatedAt: new Date() } }
    );
    const multi = await col().updateMany(
        { 'config.scopes': { $elemMatch: { type: 'own_source', feedId } } },
        { $pull: { 'config.scopes': { type: 'own_source', feedId } }, $set: { updatedAt: new Date() } }
    );
    return single.modifiedCount + multi.modifiedCount;
}

/* ── API keys ── */

const addApiKey = async (id, key) => matched(await col().updateOne({ _id: oid(id) }, { $push: { apiKeys: key } }));
const updateApiKey = async (id, keyId, fields) => matched(await col().updateOne(
    { _id: oid(id), 'apiKeys.keyId': keyId },
    { $set: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`apiKeys.$.${k}`, v])) }
));
const findByActiveKeyHash = (keyHash) => col().findOne({ apiKeys: { $elemMatch: { keyHash, isActive: true } } });

/** Per partner: how many stores, and the state of the last synced one. */
const summariseByOwner = (subs) => col().aggregate([
    { $match: { ...(subs.length ? { ownerSub: { $in: subs } } : {}), status: { $ne: 'uninstalled' } } },
    { $sort: { lastSyncAt: -1 } },
    { $group: {
        _id: '$ownerSub', total: { $sum: 1 }, active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
        lastSyncAt: { $max: '$lastSyncAt' }, lastSyncStatus: { $first: '$lastSyncStatus' }, email: { $first: '$ownerEmail' }
    } },
    { $project: { _id: 0, ownerSub: '$_id', total: 1, active: 1, lastSyncAt: 1, lastSyncStatus: 1, email: 1 } }
]).toArray();

module.exports = {
    findById, findPending, listByShop, listPendingBefore, findLatestByOwner, findLatestActiveByShop, listByOwner,
    listSyncable, listSyncableByFeed, insert, update, savePending, withShop, takePending, replaceTokens, remove,
    unlinkFeed, addApiKey, updateApiKey, findByActiveKeyHash, summariseByOwner
};
