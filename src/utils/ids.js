const { randomBytes, randomInt } = require('node:crypto');

/**
 * Ids are 24 hex characters everywhere: in URLs, in stored references and in JSON. New ones keep the
 * layout of the ids that came from the old database (seconds, process, counter), so old and new ids
 * look the same to every client and sort by creation time.
 */
const isValidId = (id) => /^[0-9a-f]{24}$/i.test(String(id));

const processPart = randomBytes(5).toString('hex');
let counter = randomInt(0x1000000);

function newId() {
    counter = (counter + 1) % 0x1000000;
    const seconds = Math.floor(Date.now() / 1000);
    return seconds.toString(16).padStart(8, '0') + processPart + counter.toString(16).padStart(6, '0');
}

module.exports = { isValidId, newId };
