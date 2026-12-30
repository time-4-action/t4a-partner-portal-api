/** Partners' own product feeds (`own_sources`), one per `feedId`. */
const { sql, retryRead } = require('../db');
const { json, withFields } = require('../db/table');
const { own_sources: table } = require('../db/tables');


const findByFeedId = (feedId) => table.findOne(sql`feed_id = ${feedId}`);
const listByOwner = (ownerSub) => table.find(sql`owner_sub = ${ownerSub}`, { order: sql`created_at NULLS FIRST, seq` });
/** Last import first. */
const listAll = () => table.find(sql`true`, { order: sql`last_import_at DESC NULLS LAST, seq` });

/** Feeds that keep the category set up to date, including the older single-set form. */
async function listFeedIdsForAiExport(exportId) {
    const docs = await table.find(sql`doc #> '{aiCategorization,enabled}' = 'true' AND (
        doc #> '{aiCategorization,exportIds}' @> ${json(exportId)} OR doc #> '{aiCategorization,exportId}' = ${json(exportId)}
    )`, { only: ['feedId'] });
    return docs.map((d) => d.feedId);
}

/** `fields` may use dotted names (`health.lastResult`). @returns {Promise<Object|null>} the changed document */
async function update(feedId, fields) {
    const [doc] = await table.update(sql`feed_id = ${feedId}`, fields);
    return doc ?? null;
}

const remove = async (feedId) => (await table.remove(sql`feed_id = ${feedId}`)).length > 0;

/** Locks the feed that is due longest and returns it. No feed goes to two callers. */
async function claimDue(now, lockedUntil, runningBy) {
    const [row] = await sql.begin((tx) => tx`
        UPDATE own_sources SET doc = ${withFields(sql`doc`, { lockedUntil, runningBy })}
        WHERE id = (
            SELECT id FROM own_sources
            WHERE schedule_enabled AND status IN ('active', 'error') AND next_run_at <= ${now}
                AND (locked_until IS NULL OR locked_until <= ${now})
            ORDER BY next_run_at, seq LIMIT 1 FOR UPDATE SKIP LOCKED
        )
        RETURNING id, doc`);
    return row ? { _id: row.id, ...table.read(row.doc) } : null;
}

/** Per partner: how many feeds, and the state of the last imported one. */
const summariseByOwner = (subs) => retryRead(() => sql`
    SELECT owner_sub AS "ownerSub", count(*)::int AS total, (count(*) FILTER (WHERE status = 'active'))::int AS active,
        max(last_import_at) AS "lastImportAt",
        (array_agg(doc #>> '{health,lastResult}' ORDER BY last_import_at DESC NULLS LAST, seq))[1] AS "lastResult",
        (array_agg(doc ->> 'ownerEmail' ORDER BY last_import_at DESC NULLS LAST, seq))[1] AS email
    FROM own_sources WHERE ${subs.length ? sql`owner_sub = ANY(${subs}::text[])` : sql`true`}
    GROUP BY owner_sub ORDER BY max(last_import_at) DESC NULLS LAST, min(seq)`);

module.exports = {
    insert: table.insert, findByFeedId, listByOwner, listAll, listFeedIdsForAiExport, update, remove, claimDue, summariseByOwner
};
