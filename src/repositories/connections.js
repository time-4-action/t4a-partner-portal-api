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

/** Work on several stores takes turns, so two callers never wait for each other's rows. */
const onSeveral = (run) => sql.begin(async (tx) => {
    await lock(tx, table.name);
    return run(tx);
});

/** The one unclaimed row of the shop. @returns {Promise<Object>} */
const savePending = (shopDomain, fields, defaults) => onSeveral(async (tx) => {
    const [row] = await tx`
        INSERT INTO shopify_connections AS c (id, doc) VALUES (${newId()}, ${json({ ...defaults, ownerSub: null, shopDomain, ...fields })})
        ON CONFLICT (owner_sub, shop_domain) DO UPDATE SET doc = ${withFields(sql`c.doc`, fields)}
        RETURNING id, doc`;
    return { _id: row.id, ...table.read(row.doc) };
});

/**
 * For deciding who a shop belongs to. `run` gets the shop's rows and what it may do with them, and
 * nobody else can link, claim or remove the shop until it is done; an error undoes everything.
 * @template T
 * @param {string} shopDomain
 * @param {(rows: Object[], shop: Object) => Promise<T>} run
 * @returns {Promise<T>}
 */
const withShop = (shopDomain, run) => onSeveral(async (tx) => {
    const db = { db: tx };
    return run(await table.find(sql`shop_domain = ${shopDomain}`, db), {
        insert: (doc) => table.insert(doc, db),
        update: (id, fields) => table.updateById(id, fields, db),
        /** Gives an unclaimed row its owner. */
        async claimPending(id, fields) {
            const [row] = await tx`
                UPDATE shopify_connections SET doc = ${withFields(sql`doc`, fields)} - 'claimTokenHash' - 'startedBy'
                WHERE ${own(id)} AND status = 'pending' RETURNING id, doc`;
            return row ? { _id: row.id, ...table.read(row.doc) } : null;
        },
        /** Moves the unclaimed row's access to a row the owner already has. */
        async mergePending(pendingId, ownedId, fields) {
            const taken = await table.remove(sql`${own(pendingId)} AND status = 'pending'`, db);
            return taken.length ? table.updateById(ownedId, fields, db) : null;
        },
        /** @returns {Promise<string[]>} the ids */
        async markUninstalled(ids) {
            const docs = await table.update(sql`id = ANY(${ids}::text[])`, { status: 'uninstalled', accessTokenEnc: null, refreshTokenEnc: null, updatedAt: new Date() }, db);
            return docs.map((d) => d._id);
        },
        /** @returns {Promise<string[]>} the ids */
        removeMany: (ids) => table.remove(sql`id = ANY(${ids}::text[])`, db)
    });
});

/** Writes a renewed token pair, unless the row no longer has one of the pairs it takes over from. */
const replaceTokens = (id, replaced, fields) => table.updateCount(sql`${own(id)} AND doc ->> 'refreshTokenEnc' = ANY(${replaced}::text[])`, fields);

const remove = async (id) => (await table.remove(own(id))).length > 0;

/**
 * Removes an unclaimed row, unless it was claimed or replaced by a newer install meanwhile.
 * @returns {Promise<Object|null>} the removed row
 */
const takePending = (id, claimTokenHash) => onSeveral(async (tx) => {
    const [row] = await tx`
        DELETE FROM shopify_connections WHERE ${own(id)} AND status = 'pending' AND doc -> 'claimTokenHash' = ${json(claimTokenHash)} RETURNING id, doc`;
    return row ? { _id: row.id, ...table.read(row.doc) } : null;
});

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
    findById: table.findById, findPending, listByShop, listPendingBefore, findLatestByOwner, findLatestActiveByShop,
    listByOwner, listSyncable, listSyncableByFeed, insert: table.insert, update: table.updateById, savePending, withShop,
    takePending, replaceTokens, remove, unlinkFeed, ...apiKeysOf(table), summariseByOwner
};
