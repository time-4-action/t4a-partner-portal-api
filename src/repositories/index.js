/**
 * Every database call of this service lives behind these modules. Nothing outside `src/repositories`
 * and `src/db` knows how a query is written.
 *
 * Documents come back as plain objects with their `_id`. Dates are `Date` objects, a field that was
 * never stored is absent, and a field stored as `null` is `null`.
 */
module.exports = {
    database: require('../db'),
    activity: require('./activity'),
    aiRuns: require('./aiRuns'),
    appRegistrations: require('./appRegistrations'),
    categories: require('./categories'),
    categorySets: require('./categorySets'),
    connections: require('./connections'),
    exportConfigs: require('./exportConfigs'),
    externalProducts: require('./externalProducts'),
    importRuns: require('./importRuns'),
    ownSources: require('./ownSources'),
    partnerNotes: require('./partnerNotes'),
    pnvRuns: require('./pnvRuns'),
    productMap: require('./productMap'),
    products: require('./products'),
    schedulerState: require('./schedulerState'),
    syncJobs: require('./syncJobs')
};
