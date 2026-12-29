/** Partners' own product feeds (`own_sources`), one per `feedId`. */
const { collection } = require('./database');

const col = () => collection('own_sources');

async function insert(doc) {
    const { insertedId } = await col().insertOne({ ...doc });
    return { ...doc, _id: insertedId };
}

const findByFeedId = (feedId) => col().findOne({ feedId });
const listByOwner = (ownerSub) => col().find({ ownerSub }).sort({ createdAt: 1 }).toArray();
/** Last import first. */
const listAll = () => col().find({}).sort({ 'health.lastImportAt': -1 }).toArray();

/** Feeds that keep the category set up to date, including the older single-set form. */
async function listFeedIdsForAiExport(exportId) {
    const docs = await col().find({
        'aiCategorization.enabled': true,
        $or: [{ 'aiCategorization.exportIds': exportId }, { 'aiCategorization.exportId': exportId }]
    }, { projection: { feedId: 1 } }).toArray();
    return docs.map((d) => d.feedId);
}

/** `fields` may use dotted names (`health.lastResult`). @returns {Promise<Object|null>} the changed document */
const update = (feedId, fields) => col().findOneAndUpdate({ feedId }, { $set: fields }, { returnDocument: 'after' });

async function remove(feedId) {
    const res = await col().deleteOne({ feedId });
    return res.deletedCount > 0;
}

/** Locks the feed that is due longest and returns it. No feed goes to two callers. */
const claimDue = (now, lockedUntil, runningBy) => col().findOneAndUpdate(
    {
        'schedule.enabled': true,
        status: { $in: ['active', 'error'] },
        nextRunAt: { $ne: null, $lte: now },
        $or: [{ lockedUntil: null }, { lockedUntil: { $lte: now } }]
    },
    { $set: { lockedUntil, runningBy } },
    { sort: { nextRunAt: 1 }, returnDocument: 'after' }
);

/** Per partner: how many feeds, and the state of the last imported one. */
const summariseByOwner = (subs) => col().aggregate([
    { $match: subs.length ? { ownerSub: { $in: subs } } : {} },
    { $sort: { 'health.lastImportAt': -1 } },
    { $group: {
        _id: '$ownerSub', total: { $sum: 1 }, active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } },
        lastImportAt: { $max: '$health.lastImportAt' }, lastResult: { $first: '$health.lastResult' }, email: { $first: '$ownerEmail' }
    } },
    { $project: { _id: 0, ownerSub: '$_id', total: 1, active: 1, lastImportAt: 1, lastResult: 1, email: 1 } }
]).toArray();

module.exports = { insert, findByFeedId, listByOwner, listAll, listFeedIdsForAiExport, update, remove, claimDue, summariseByOwner };
