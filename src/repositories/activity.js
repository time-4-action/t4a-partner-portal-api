/** What partners did (`activity_log`) and one row per partner with the last activity (`partner_activity`). */
const { sql, retryRead } = require('../db');
const { json } = require('../db/table');
const { newId } = require('../utils/ids');
const { activity_log: log, partner_activity: rollup } = require('../db/tables');

const ofPartners = (subs) => (subs.length ? sql`owner_sub = ANY(${subs}::text[])` : sql`true`);

/**
 * Marks the partner active now. Counts a login when the last activity is older than `gapMs`; of
 * several requests at the same moment only one counts.
 * @returns {Promise<boolean>} whether this was a login
 */
async function touch(ownerSub, email, gapMs) {
    const now = new Date();
    const idleSince = new Date(now - gapMs);
    const [{ isLogin }] = await sql.begin((tx) => tx`
        INSERT INTO partner_activity AS p (id, doc) VALUES (${newId()}, ${json({ ownerSub, email, lastActiveAt: now, loginCount: 1 })})
        ON CONFLICT (owner_sub) DO UPDATE SET doc = p.doc || ${json({ email, lastActiveAt: now })}
            || CASE WHEN p.last_active_at IS NULL OR p.last_active_at < ${idleSince}
               THEN jsonb_build_object('loginCount', coalesce((p.doc ->> 'loginCount')::numeric, 0) + 1) ELSE '{}' END
        RETURNING old.last_active_at IS NULL OR old.last_active_at < ${idleSince} AS "isLogin"`);
    return isLogin;
}

const findPartner = (ownerSub) => rollup.findOne(sql`owner_sub = ${ownerSub}`);
const listPartners = (subs) => rollup.find(ofPartners(subs));

/** Newest first. */
const listEvents = (ownerSub, limit, eventType) => log.find(
    sql`owner_sub = ${ownerSub} ${eventType ? sql`AND event_type = ${eventType}` : sql``}`, { order: sql`happened_at DESC NULLS LAST, seq`, limit }
);

/** @returns {Promise<Array<{ownerSub:string, count:number}>>} */
const countEventsByPartner = (eventType, since, subs) => retryRead(() => sql`
    SELECT owner_sub AS "ownerSub", count(*)::int AS count FROM activity_log
    WHERE ${ofPartners(subs)} AND event_type = ${eventType} AND happened_at >= ${since}
    GROUP BY owner_sub ORDER BY min(seq)`);

/** Most frequent first. @returns {Promise<Array<{ownerSub:string, eventType:string, count:number}>>} */
const countEventsByPartnerAndType = (subs) => retryRead(() => sql`
    SELECT owner_sub AS "ownerSub", event_type AS "eventType", count(*)::int AS count FROM activity_log
    WHERE ${ofPartners(subs)} GROUP BY owner_sub, event_type ORDER BY count(*) DESC, min(seq)`);

/** Most frequent first. @returns {Promise<Array<{resourceId:string|null, count:number}>>} */
const topResources = (ownerSub, eventType, since, limit) => retryRead(() => sql`
    SELECT doc ->> 'resourceId' AS "resourceId", count(*)::int AS count FROM activity_log
    WHERE owner_sub = ${ownerSub} AND event_type = ${eventType} AND happened_at >= ${since}
    GROUP BY 1 ORDER BY count(*) DESC, min(seq) LIMIT ${limit}`);

module.exports = { insert: log.insert, touch, findPartner, listPartners, listEvents, countEventsByPartner, countEventsByPartnerAndType, topResources };
