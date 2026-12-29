/** Partners' export configurations with their owner, access list and API keys (`export_configs`). */
const { collection, oid } = require('./database');

const col = () => collection('export_configs');
const matched = (res) => res.matchedCount > 0;

const findById = (id) => col().findOne({ _id: oid(id) });
const findActiveById = (id) => col().findOne({ _id: oid(id), isActive: true });

/** Another active configuration of the same owner with this name; `ownerSub` null means ownerless. */
const findActiveByName = (name, ownerSub, exceptId) => col().findOne({
    name, isActive: true, 'owner.sub': ownerSub, ...(exceptId ? { _id: { $ne: oid(exceptId) } } : {})
});

/**
 * Configurations the user may see: ownerless ones, their own, and those shared with them.
 * @param {{ field: string, descending: boolean }} sort any field, also a dotted one
 */
function list({ isActive, preset, sub, email, sort, limit }) {
    const access = [{ 'owner.sub': null }];
    if (sub) access.push({ 'owner.sub': sub }, { 'accessList.sub': sub });
    if (email) access.push({ 'accessList.email': email });
    return col().find({ isActive, $or: access, ...(preset ? { preset } : {}) })
        .sort({ [sort.field]: sort.descending ? -1 : 1 }).limit(limit).toArray();
}

async function insert(doc) {
    const { insertedId } = await col().insertOne({ ...doc });
    return { ...doc, _id: insertedId };
}

/** @returns {Promise<Object|null>} the changed document */
const update = (id, fields) => col().findOneAndUpdate({ _id: oid(id) }, { $set: fields }, { returnDocument: 'after' });

/** @returns {Promise<boolean>} */
async function remove(id) {
    const res = await col().deleteOne({ _id: oid(id) });
    return res.deletedCount > 0;
}

/** Configurations from before ownership existed get an empty owner, access list and key list. */
const backfillOwners = () => col().updateMany(
    { owner: { $exists: false } }, { $set: { owner: { sub: null, email: null }, accessList: [], apiKeys: [] } }
);

/* ── Access list ── */

/** @returns {Promise<'added'|'duplicate'|'missing'>} */
async function addAccess(id, entry) {
    if (await col().findOne({ _id: oid(id), 'accessList.email': entry.email })) return 'duplicate';
    return matched(await col().updateOne({ _id: oid(id) }, { $push: { accessList: entry } })) ? 'added' : 'missing';
}

/** @returns {Promise<boolean>} whether the configuration exists */
const removeAccess = async (id, email) => matched(await col().updateOne({ _id: oid(id) }, { $pull: { accessList: { email } } }));

/** Access is granted by e-mail; the first sign-in fills in who that is. */
const claimAccess = (id, email, sub) => col().updateOne(
    { _id: oid(id), 'accessList.email': email, 'accessList.sub': null }, { $set: { 'accessList.$.sub': sub } }
);

/* ── API keys ── */

const addApiKey = async (id, key) => matched(await col().updateOne({ _id: oid(id) }, { $push: { apiKeys: key } }));
const updateApiKey = async (id, keyId, fields) => matched(await col().updateOne(
    { _id: oid(id), 'apiKeys.keyId': keyId },
    { $set: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`apiKeys.$.${k}`, v])) }
));
const findByActiveKeyHash = (keyHash) => col().findOne({ apiKeys: { $elemMatch: { keyHash, isActive: true } } });

/* ── Partner admin ── */

/** @returns {Promise<Array<{ownerSub:string|null, count:number, email:string|null}>>} */
const countByOwner = (subs) => col().aggregate([
    { $match: subs.length ? { 'owner.sub': { $in: subs } } : {} },
    { $group: { _id: '$owner.sub', count: { $sum: 1 }, email: { $first: '$owner.email' } } },
    { $project: { _id: 0, ownerSub: '$_id', count: 1, email: 1 } }
]).toArray();

/** Owned by or shared with the partner, only the fields the admin shows. */
const listForPartner = (sub) => col().find({ $or: [{ 'owner.sub': sub }, { 'accessList.sub': sub }] })
    .project({ name: 1, description: 1, isActive: 1, preset: 1, createdAt: 1, updatedAt: 1, 'owner.sub': 1 }).toArray();

module.exports = {
    findById, findActiveById, findActiveByName, list, insert, update, remove, backfillOwners,
    addAccess, removeAccess, claimAccess, addApiKey, updateApiKey, findByActiveKeyHash, countByOwner, listForPartner
};
