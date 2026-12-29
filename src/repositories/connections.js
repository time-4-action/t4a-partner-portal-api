/**
 * Connected Shopify stores (`shopify_connections`), one per owner and shop; a store waiting to be
 * claimed has no owner. Tokens are stored as the app encrypted them and pass through untouched.
 */
const { sql, lock, retryRead } = require('../db');
const { json, withFields } = require('../db/table');
const { newId } = require('../utils/ids');
const { apiKeysOf } = require('./apiKeys');
const { shopify_connections: table } = require('../db/tables');

const own = (id) => sql`id = ${String(id).toLowerCase()}`;
const lastFirst = () => sql`updated_at DESC NULLS LAST, seq`;

const findByOwnerAndShop = (ownerSub, shopDomain) => table.findOne(sql`owner_sub IS NOT DISTINCT FROM ${ownerSub} AND shop_domain = ${shopDomain}`);
const findPending = (shopDomain, claimTokenHash) => table.findOne(
    sql`shop_domain = ${shopDomain} AND status = 'pending' AND doc -> 'claimTokenHash' = ${json(claimTokenHash)}`
);
const listByShop = (shopDomain) => table.find(sql`shop_domain = ${shopDomain}`);
const listPendingBefore = (cutoff) => table.find(sql`status = 'pending' AND created_at < ${cutoff}`);

/** The owner's store changed last, uninstalled ones aside. */
const findLatestByOwner = (ownerSub) => table.findOne(sql`owner_sub = ${ownerSub} AND status IS DISTINCT FROM 'uninstalled'`, { order: lastFirst() });
const findLatestActiveByShop = (shopDomain) => table.findOne(sql`shop_domain = ${shopDomain} AND status = 'active'`, { order: lastFirst() });
/** First installed first. */
const listByOwner = (ownerSub) => table.find(
    sql`owner_sub = ${ownerSub} AND status IS DISTINCT FROM 'uninstalled'`, { order: sql`installed_at NULLS FIRST, seq` }
);

const canSync = () => sql`status = 'active' AND doc ->> 'accessTokenEnc' IS NOT NULL`;
const sellsFeed = (feedId) => ({
    single: sql`doc #> '{config,scope}' @> ${json({ type: 'own_source', feedId })}`,
    listed: sql`doc #> '{config,scopes}' @> ${json([{ type: 'own_source', feedId }])}`
});

/** Active stores with a token and at least one source. @returns {Promise<Array<{_id, shopDomain}>>} */
const listSyncable = () => table.find(sql`${canSync()} AND (
    doc #>> '{config,exportConfigId}' IS NOT NULL OR doc #> '{config,scope,type}' IS NOT NULL OR doc #> '{config,scopes,0}' IS NOT NULL
)`, { only: ['shopDomain'] });

/** Active stores with a token that sell from the feed. @returns {Promise<Array<{_id, shopDomain}>>} */
const listSyncableByFeed = (feedId) => table.find(
    sql`${canSync()} AND (${sellsFeed(feedId).single} OR ${sellsFeed(feedId).listed})`, { only: ['shopDomain'] }
);

/** The one unclaimed row of the shop. @returns {Promise<Object>} */
async function savePending(shopDomain, fields, defaults) {
    const [row] = await sql`
        INSERT INTO shopify_connections AS c (id, doc) VALUES (${newId()}, ${json({ ...defaults, ownerSub: null, shopDomain, ...fields })})
        ON CONFLICT (owner_sub, shop_domain) DO UPDATE SET doc = ${withFields(sql`c.doc`, fields)}
        RETURNING id, doc`;
    return { _id: row.id, ...table.read(row.doc) };
}

/** Gives an unclaimed row its owner. */
async function claimPending(id, fields) {
    const [row] = await sql`
        UPDATE shopify_connections SET doc = ${withFields(sql`doc`, fields)} - 'claimTokenHash' WHERE ${own(id)} RETURNING id, doc`;
    return row ? { _id: row.id, ...table.read(row.doc) } : null;
}

/** Work on several stores takes turns, so two callers never wait for each other's rows. */
const onSeveral = (run) => sql.begin(async (tx) => {
    await lock(tx, table.name);
    return run(tx);
});

/** Moves the unclaimed row's access to a row the owner already has. */
const mergePending = (pendingId, ownedId, fields) => onSeveral(async (tx) => {
    const owned = await table.updateById(ownedId, fields, { db: tx });
    await table.remove(own(pendingId), { db: tx });
    return owned;
});

/** @returns {Promise<string[]>} ids of the shop's rows */
const markUninstalled = (shopDomain) => onSeveral(async (tx) => {
    const docs = await table.update(sql`shop_domain = ${shopDomain}`, {
        status: 'uninstalled', accessTokenEnc: null, refreshTokenEnc: null, updatedAt: new Date()
    }, { db: tx });
    return docs.map((d) => d._id);
});

/** @returns {Promise<string[]>} ids of the deleted rows */
const removeByShop = (shopDomain) => onSeveral((tx) => table.remove(sql`shop_domain = ${shopDomain}`, { db: tx }));

const remove = async (id) => (await table.remove(own(id))).length > 0;

/** Takes the feed out of every store's sources. @returns {Promise<number>} changes made */
const unlinkFeed = (feedId) => onSeveral(async (tx) => {
    const { single, listed } = sellsFeed(feedId);
    const cleared = await table.updateCount(single, { 'config.scope': null, updatedAt: new Date() }, { db: tx });
    const { count: shortened } = await tx`
        UPDATE shopify_connections SET doc = ${withFields(sql`doc`, { updatedAt: new Date() })}
            || jsonb_build_object('config', doc_pull(doc -> 'config', 'scopes', ${json({ type: 'own_source', feedId })}))
        WHERE ${listed}`;
    return cleared + shortened;
});

/** Per partner: how many stores, and the state of the last synced one. */
const summariseByOwner = (subs) => retryRead(() => sql`
    SELECT owner_sub AS "ownerSub", count(*)::int AS total, (count(*) FILTER (WHERE status = 'active'))::int AS active,
        max(last_sync_at) AS "lastSyncAt",
        (array_agg(doc ->> 'lastSyncStatus' ORDER BY last_sync_at DESC NULLS LAST, seq))[1] AS "lastSyncStatus",
        (array_agg(doc ->> 'ownerEmail' ORDER BY last_sync_at DESC NULLS LAST, seq))[1] AS email
    FROM shopify_connections
    WHERE status IS DISTINCT FROM 'uninstalled' AND ${subs.length ? sql`owner_sub = ANY(${subs}::text[])` : sql`true`}
    GROUP BY owner_sub ORDER BY max(last_sync_at) DESC NULLS LAST, min(seq)`);

module.exports = {
    findById: table.findById, findByOwnerAndShop, findPending, listByShop, listPendingBefore, findLatestByOwner, findLatestActiveByShop,
    listByOwner, listSyncable, listSyncableByFeed, insert: table.insert, update: table.updateById, savePending, claimPending, mergePending,
    markUninstalled, removeByShop, remove, unlinkFeed, ...apiKeysOf(table), summariseByOwner
};
