/** Products imported from partners' own feeds (`external_products`), one per feed and `externalId`. */
const { sql, lock, retryRead } = require('../db');
const { json, texts, withFields } = require('../db/table');
const { OVERVIEW_FIELDS, FACT_FIELDS, notSwitchedOff, isNamed, byName, replaceAiCategory, clearAiCategories } = require('./productQueries');
const { external_products: table } = require('../db/tables');

/** Everything that writes several products takes turns, so two writers never wait for each other's rows. */
const WRITERS = table.name;

/** @returns {Promise<{created:number, updated:number}>} */
const upsertMany = (feedId, ownerSub, importRunId, docs) => table.writeByKey(docs.map((d) => ({
    key: d.externalId, set: { ...d, feedId, ownerSub, importRunId, importedAt: new Date() }, defaults: { createdAt: new Date() }
})), { column: 'external_id', within: sql`feed_id = ${feedId}`, subject: WRITERS });

/** Changes the product and all its variants for everything the given run did not bring. */
async function patchMissingFromRun(feedId, importRunId, patch, variantPatch) {
    return sql.begin(async (tx) => {
        await lock(tx, WRITERS);
        const { count } = await tx`
            UPDATE external_products SET doc = ${withFields(sql`doc`, { ...patch, importedAt: new Date() })} || jsonb_build_object('child_products',
                CASE WHEN jsonb_typeof(doc -> 'child_products') = 'array' THEN (
                    SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(v) = 'object' THEN v ELSE '{}' END || ${json(variantPatch)} ORDER BY n), '[]')
                    FROM jsonb_array_elements(doc -> 'child_products') WITH ORDINALITY AS t(v, n)
                ) END)
            WHERE feed_id = ${feedId} AND import_run_id IS DISTINCT FROM ${importRunId}`;
        return count;
    });
}
const zeroStockMissingFromRun = (feedId, runId) => patchMissingFromRun(feedId, runId, { stock_amount: 0 }, { stock_amount: 0 });
const delistMissingFromRun = (feedId, runId) => patchMissingFromRun(feedId, runId, { published: false, active: false }, { published: false });

const byExternalId = () => sql`external_id, seq`;

const listPublished = (feedId) => table.find(sql`feed_id = ${feedId} AND active AND published`, { order: byExternalId() });
const listByFeed = (feedId, limit) => table.find(sql`feed_id = ${feedId}`, { order: byName(), limit });

async function countByFeed(feedId) {
    const [{ count }] = await retryRead(() => sql`SELECT count(*)::int FROM external_products WHERE feed_id = ${feedId}`);
    return count;
}

const deleteByFeed = (feedId) => sql.begin(async (tx) => {
    await lock(tx, WRITERS);
    return (await table.remove(sql`feed_id = ${feedId}`, { db: tx })).length;
});

/** Only rows of these feeds; null means every feed. */
const inFeeds = (visible) => (visible ? sql`feed_id = ANY(${visible}::text[])` : sql`true`);

/** Products of the given feeds plus any product already in the category set, in name order, as far as they are visible. */
const listForOverview = (exportId, feedIds, visible = null) => table.find(
    sql`${notSwitchedOff()} AND ${inFeeds(visible)} AND (feed_id = ANY(${feedIds}::text[]) OR ai_set_ids @> ARRAY[${exportId}]::text[])`,
    { order: byName(), only: [...OVERVIEW_FIELDS, 'feedId', 'vendor'] }
);

const findFirstNamed = (feedId) => table.findOne(sql`${isNamed()} AND feed_id = ${feedId}`, { order: byName() });
const listByCodes = (ownerSub, feedIds, codes) => table.find(
    sql`owner_sub IS NOT DISTINCT FROM ${ownerSub} AND feed_id = ANY(${feedIds}::text[]) AND code = ANY(${texts(codes)})`, { only: FACT_FIELDS }
);

/**
 * Products without a current category in the set: none at all, or one made from other content than
 * the product has now. A category somebody set by hand is always current.
 */
const listNeedingAiCategory = (feedId, exportId) => table.find(sql`feed_id = ${feedId} AND NOT EXISTS (
    SELECT FROM jsonb_array_elements(doc_list(doc -> 'ai_categories')) c
    WHERE c -> 'exportId' = ${json(exportId)} AND (c -> 'manual' = 'true' OR c -> 'contentHash' IS NOT DISTINCT FROM doc -> 'contentHash')
)`, { order: byExternalId() });

/** Replaces the category of each product (by `code`) in the entry's category set. */
async function replaceAiCategories(feedId, entries) {
    // One statement changes a row once, so the second entry of a code goes into a second round, and so on.
    const rounds = [];
    const seen = new Map();
    for (const entry of entries) {
        const round = seen.get(entry.code) ?? 0;
        seen.set(entry.code, round + 1);
        (rounds[round] ??= []).push(entry);
    }
    if (!rounds.length) return;
    await sql.begin(async (tx) => {
        await lock(tx, WRITERS);
        for (const changes of rounds) {
            await tx`
                UPDATE external_products AS p SET doc = doc_push(
                    doc_pull(p.doc, 'ai_categories', jsonb_build_object('exportId', c #> '{category,exportId}')), 'ai_categories', c -> 'category')
                FROM jsonb_array_elements(${json(changes)}) AS c
                WHERE p.id = (SELECT id FROM external_products WHERE feed_id = ${feedId} AND code = doc_text(c -> 'code') ORDER BY ${byExternalId()} LIMIT 1)`;
        }
    });
}

module.exports = {
    upsertMany, zeroStockMissingFromRun, delistMissingFromRun, listPublished, listByFeed, countByFeed, deleteByFeed,
    listForOverview, findFirstNamed, listByCodes, listNeedingAiCategory, replaceAiCategories,
    /** `visible` as in `listForOverview`; a product of another feed counts as not found. */
    replaceAiCategory: (id, exportId, category, visible = null) => replaceAiCategory(table, id, exportId, category, inFeeds(visible)),
    clearAiCategories: (exportId, visible = null) => clearAiCategories(table, exportId, inFeeds(visible))
};
