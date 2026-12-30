const running = new Map();

/**
 * Requests for the same large answer at the same moment share one piece of work instead of each
 * reading the whole catalogue. Nothing is kept once it is done, so the next request reads afresh.
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} run
 * @returns {Promise<T>} the same value for everybody: do not change it
 */
function share(key, run) {
    let work = running.get(key);
    if (!work) {
        work = run().finally(() => running.delete(key));
        running.set(key, work);
    }
    return work;
}

module.exports = { share };
