/** What partners did (`activity_log`) and one row per partner with the last activity (`partner_activity`). */
const { collection } = require('./database');

const log = () => collection('activity_log');
const rollup = () => collection('partner_activity');
const ofPartners = (subs) => (subs.length ? { ownerSub: { $in: subs } } : {});

const insert = (event) => log().insertOne({ ...event });

/**
 * Marks the partner active now. Counts a login when the last activity is older than `gapMs`.
 * @returns {Promise<boolean>} whether this was a login
 */
async function touch(ownerSub, email, gapMs) {
    const now = new Date();
    const prev = await rollup().findOne({ ownerSub }, { projection: { lastActiveAt: 1 } });
    const isLogin = !prev?.lastActiveAt || now - new Date(prev.lastActiveAt) > gapMs;
    await rollup().updateOne(
        { ownerSub },
        { $set: { ownerSub, email, lastActiveAt: now }, ...(isLogin ? { $inc: { loginCount: 1 } } : {}) },
        { upsert: true }
    );
    return isLogin;
}

const findPartner = (ownerSub) => rollup().findOne({ ownerSub });
const listPartners = (subs) => rollup().find(ofPartners(subs)).toArray();

/** Newest first. */
const listEvents = (ownerSub, limit, eventType) => log()
    .find({ ownerSub, ...(eventType ? { eventType } : {}) }).sort({ timestamp: -1 }).limit(limit).toArray();

/** @returns {Promise<Array<{ownerSub:string, count:number}>>} */
const countEventsByPartner = (eventType, since, subs) => log().aggregate([
    { $match: { ...ofPartners(subs), eventType, timestamp: { $gte: since } } },
    { $group: { _id: '$ownerSub', count: { $sum: 1 } } },
    { $project: { _id: 0, ownerSub: '$_id', count: 1 } }
]).toArray();

/** Most frequent first. @returns {Promise<Array<{ownerSub:string, eventType:string, count:number}>>} */
const countEventsByPartnerAndType = (subs) => log().aggregate([
    { $match: ofPartners(subs) },
    { $group: { _id: { ownerSub: '$ownerSub', eventType: '$eventType' }, count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $project: { _id: 0, ownerSub: '$_id.ownerSub', eventType: '$_id.eventType', count: 1 } }
]).toArray();

/** Most frequent first. @returns {Promise<Array<{resourceId:string|null, count:number}>>} */
const topResources = (ownerSub, eventType, since, limit) => log().aggregate([
    { $match: { ownerSub, eventType, timestamp: { $gte: since } } },
    { $group: { _id: '$resourceId', count: { $sum: 1 } } },
    { $sort: { count: -1 } },
    { $limit: limit },
    { $project: { _id: 0, resourceId: '$_id', count: 1 } }
]).toArray();

module.exports = { insert, touch, findPartner, listPartners, listEvents, countEventsByPartner, countEventsByPartnerAndType, topResources };
