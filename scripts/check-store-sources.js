/**
 * Read only. Lists what the owner rules would stop, to run on a copy of the data before a release:
 * connected stores with a source their owner may not use (their sync would fail), and shops that are
 * connected to more than one account.
 *
 *   MONGO_URI=... MONGO_DB_NAME=... ANTHROPIC_API_KEY=unused node scripts/check-store-sources.js
 */
const { connectToDb, getDb } = require('../src/services/db/mongo.service');
const { getScopeList } = require('../src/services/shopify/shopifySync.service');
const { assertSourcesAllowed } = require('../src/services/sourceAccess.service');

(async () => {
    await connectToDb();
    const stores = await getDb().collection('shopify_connections').find({ ownerSub: { $ne: null }, status: { $in: ['active', 'error'] } }).toArray();
    let refused = 0;
    for (const store of stores) {
        try {
            await assertSourcesAllowed(store, getScopeList(store));
        } catch (error) {
            if (error.code !== 'FORBIDDEN') throw error;
            refused++;
            console.log(`refused  ${store._id}  ${error.message}`);
        }
    }
    const active = stores.filter((s) => s.status === 'active').map((s) => s.shopDomain);
    const twice = [...new Set(active.filter((shop, i) => active.indexOf(shop) !== i))];
    const unowned = await getDb().collection('export_configs').countDocuments({ isActive: true, 'owner.sub': null });
    console.log(`${stores.length} connected stores, ${refused} with a refused source`);
    console.log(`${twice.length} shops active under more than one account`);
    console.log(`${unowned} active exports without an owner (only staff can change these)`);
    process.exit(0);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
