/** One of several processes working on the same database at once; see test/db/concurrency.db.js. */
require('./env');
const repositories = require('../../src/repositories');

const shuffled = (list) => list.map((v) => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);

const tasks = {
    migrate: () => repositories.database.migrate(),

    /** Many calls of one repository method at the same moment. */
    calls: ({ repository, method, args, times }) => Promise.all(Array.from({ length: times }, () => repositories[repository][method](
        ...args.map((a) => (a?.date ? new Date(a.date) : a))
    ))),

    async claimFeeds({ now, until, name }) {
        const claimed = [];
        for (;;) {
            const feed = await repositories.ownSources.claimDue(new Date(now), new Date(until), name);
            if (!feed) return claimed;
            claimed.push(feed.feedId);
        }
    },

    /** Different accounts (or one account) taking the same shop at the same moment, each in its own way. */
    async takeShop({ shopDomain, ways, name, claimTokenHash, one }) {
        const service = require('../../src/services/shopify/shopifyConnection.service');
        const pending = await repositories.connections.findPending(shopDomain, claimTokenHash);
        const how = {
            claim: (ownerSub) => service.claimPendingConnection({ shopDomain, claimTokenHash, ownerSub }),
            token: (ownerSub) => service.upsertCustomAppConnection({ shopDomain, ownerSub, accessToken: `token-${ownerSub}` }),
            oauth: (ownerSub) => service.upsertConnection({ shopDomain, ownerSub, accessToken: `token-${ownerSub}` }),
            ownApp: (ownerSub) => service.upsertCustomOAuthConnection({ shopDomain, ownerSub, accessToken: `token-${ownerSub}`, appClientId: 'a', appClientSecret: 's' }),
            drop: async () => { await service.takePendingConnection(pending); throw Object.assign(new Error(), { code: 'dropped' }); }
        };
        return Promise.all(shuffled(ways).map((way, i) => {
            const ownerSub = one ?? `${name}-${i}`;
            return how[way](ownerSub).then(() => ({ ownerSub, way, ok: true }), (error) => ({ ownerSub, way, code: error.code }));
        }));
    },

    async catalogue({ codes, name }) {
        await Promise.all([
            repositories.products.upsertByCode(shuffled(codes).map((code) => ({ code, product_name: code, by: name }))),
            repositories.products.addAiCategories(shuffled(codes).map((code) => ({ code, category: { exportId: name, categoryId: '1', categoryName: 'One' } }))),
            repositories.products.clearAiCategories('old'),
            repositories.products.deactivateMissing(codes)
        ]);
    },

    async productMap({ connectionId, skus, name }) {
        const rows = shuffled(skus).map((sku) => ({ sku, parentCode: 'P', by: name }));
        await Promise.all([
            repositories.productMap.upsertMany(connectionId, rows),
            repositories.productMap.updateMany(connectionId, shuffled(rows).map(({ sku }) => ({ sku, fields: { [name]: true } }))),
            repositories.productMap.updateBySkus(connectionId, skus, { state: 'synced' })
        ]);
        await repositories.productMap.updateMany(connectionId, rows.map(({ sku }) => ({ sku, fields: { [name]: true } })));
    }
};

process.on('message', async ({ task, options }) => {
    try {
        process.send({ result: await tasks[task](options) ?? null });
    } catch (error) {
        process.send({ error: error.message });
    }
    await repositories.database.close();
    process.disconnect();
});
process.send({ ready: true });
