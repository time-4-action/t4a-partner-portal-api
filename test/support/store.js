/**
 * The database of the API tests: a PostgreSQL (or, with `TEST_BACKEND=mongo`, a MongoDB) database of
 * their own, see `backend.js`.
 *
 * Require this file before anything from `src/`.
 */
require('./env');
require('./network-guard');
const backend = require('./backend');
const { newId } = require('../../src/utils/ids');

module.exports = {
    start: () => backend.start(),
    /** Adds documents and returns the first one's id as a string. */
    async seed(collection, ...docs) {
        const withIds = docs.map((d) => ({ ...d, _id: String(d._id ?? newId()) }));
        await backend.seed(collection, withIds);
        return withIds[0]._id;
    },
    /** Every document, or those whose own fields equal the query. */
    rows: async (collection, query = {}) => (await backend.dump(collection)).filter((d) => Object.entries(query).every(([k, v]) => d[k] === v)),
    clear: () => backend.clear(),
    stop: () => backend.stop()
};
