/**
 * Keeps the old version from pushing old stock and prices while it catches up. Only for the way back
 * (see README.md), run by hand on MongoDB:
 *
 *   MONGO_URI=... MONGO_DB_NAME=... node scripts/mongo-migration/way-back.js hold|release [--dry-run]
 *
 * `hold`, before the old version starts: every active store becomes `active-hold`, a status no version
 * pushes to, and is noted in the collection `way_back`. Installs that wait to be claimed are deleted,
 * because the old version would uninstall the app from a store that was claimed since.
 *
 * `release`, when its data is new again: the noted stores that still are on hold become active, each
 * one only when the catalogue and all feeds it sells were fetched since `hold`. Exit code 0 only when
 * no store is left on hold; run it again after the missing import.
 *
 * It only changes MongoDB. It loads nothing of the service and cannot reach a store.
 */
const { MongoClient } = require('mongodb');

const HOLD = 'active-hold';

async function hold(db, dryRun) {
    const stores = db.collection('shopify_connections');
    const active = await stores.find({ status: 'active' }, { projection: { shopDomain: 1 } }).toArray();
    const pending = await stores.find({ status: 'pending' }, { projection: { shopDomain: 1 } }).toArray();
    for (const s of active) console.log(`hold     ${s._id} ${s.shopDomain}`);
    for (const s of pending) console.log(`delete   ${s._id} ${s.shopDomain} (install waiting to be claimed)`);
    for (const { _id: status, n } of await stores.aggregate([{ $match: { status: { $nin: ['active', 'pending'] } } }, { $group: { _id: '$status', n: { $sum: 1 } } }]).toArray()) {
        console.log(`leave    ${n} with status ${status}`);
    }
    if (dryRun) { console.log('Dry run: nothing was changed.'); return 0; }
    // Noted first: a store on hold that is not in the note would never be released.
    await db.collection('way_back').updateOne({ _id: 'hold' }, {
        $setOnInsert: { at: new Date() }, $addToSet: { stores: { $each: active.map((s) => s._id) } }
    }, { upsert: true });
    await stores.updateMany({ _id: { $in: active.map((s) => s._id) }, status: 'active' }, { $set: { status: HOLD } });
    await stores.deleteMany({ _id: { $in: pending.map((s) => s._id) }, status: 'pending' });
    const left = await stores.countDocuments({ status: { $in: ['active', 'pending'] } });
    console.log(left ? `ERROR  ${left} store(s) became active or pending meanwhile. Is a version still running?` : `${active.length} store(s) on hold. The old version can start, with both schedulers off.`);
    return left ? 1 : 0;
}

/** The feeds a store sells; a source that is switched off does not run. */
function feedsOf({ config = {} }) {
    const scopes = config.scopes?.length ? config.scopes : [config.scope];
    return [...new Set(scopes.filter((s) => s?.type === 'own_source' && s.enabled !== false).map((s) => s.feedId))];
}

async function release(db, dryRun) {
    const note = await db.collection('way_back').findOne({ _id: 'hold' });
    if (!note) { console.log('ERROR  Nothing was put on hold here.'); return 1; }
    const since = (date) => !!date && date > note.at;
    const catalogue = await db.collection('scheduler_state').findOne({ _id: 'pnv-products-sync' });
    const missing = [];
    if (!since(catalogue?.lastStartedAt) || !since(catalogue?.lastFinishedAt) || catalogue.lastResult !== 'ok') missing.push('the catalogue');
    const fresh = new Set((await db.collection('own_sources').find({}, { projection: { feedId: 1, 'health.lastImportAt': 1 } }).toArray())
        .filter((f) => since(f.health?.lastImportAt)).map((f) => f.feedId));

    const stores = db.collection('shopify_connections');
    const ready = [];
    let left = 0;
    for (const store of await stores.find({ _id: { $in: note.stores }, status: HOLD }, { projection: { shopDomain: 1, config: 1 } }).toArray()) {
        const old = [...missing, ...feedsOf(store).filter((id) => !fresh.has(id)).map((id) => `feed ${id}`)];
        if (old.length) { left += 1; console.log(`on hold  ${store._id} ${store.shopDomain}: not fetched since the hold: ${old.join(', ')}`); } else {
            ready.push(store._id);
            console.log(`release  ${store._id} ${store.shopDomain}`);
        }
    }
    if (dryRun) { console.log('Dry run: nothing was changed.'); return left ? 1 : 0; }
    await stores.updateMany({ _id: { $in: ready }, status: HOLD }, { $set: { status: 'active' } });
    console.log(`${ready.length} store(s) are active again, ${left} still on hold.`);
    if (!left) await db.collection('way_back').deleteOne({ _id: 'hold' });
    return left ? 1 : 0;
}

async function main() {
    const [what, ...rest] = process.argv.slice(2);
    const { MONGO_URI, MONGO_DB_NAME } = process.env;
    const run = { hold, release }[what];
    if (!run || rest.some((a) => a !== '--dry-run') || !MONGO_URI || !MONGO_DB_NAME) {
        console.error('Usage: MONGO_URI=... MONGO_DB_NAME=... node scripts/mongo-migration/way-back.js hold|release [--dry-run]');
        return 2;
    }
    const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 10_000 });
    try {
        await client.connect();
        return await run(client.db(MONGO_DB_NAME), rest.includes('--dry-run'));
    } finally {
        await client.close();
    }
}

main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(`Failed: ${error.message}`);
    process.exitCode = 1;
});
