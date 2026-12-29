/**
 * Read only. Lists what the owner rules would stop, to run on a copy of the data before a release:
 * connected stores with a source their owner may not use (their sync would fail), and shops that are
 * connected to more than one account.
 *
 *   DATABASE_URL=... ANTHROPIC_API_KEY=unused node scripts/check-store-sources.js
 */
const { sql, close } = require('../src/db');
const { shopify_connections } = require('../src/db/tables');
const { getScopeList } = require('../src/services/shopify/shopifySync.service');
const { assertSourcesAllowed } = require('../src/services/sourceAccess.service');

(async () => {
    const stores = await shopify_connections.find(sql`owner_sub IS NOT NULL AND status IN ('active', 'error')`);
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
    const [{ unowned }] = await sql`SELECT count(*)::int AS unowned FROM export_configs WHERE is_active AND owner_sub IS NULL`;
    console.log(`${stores.length} connected stores, ${refused} with a refused source`);
    console.log(`${twice.length} shops active under more than one account`);
    console.log(`${unowned} active exports without an owner (only staff can change these)`);
    await close();
})().catch((error) => {
    console.error(error);
    process.exit(1);
});
