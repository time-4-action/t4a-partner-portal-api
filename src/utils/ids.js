/** Document ids are 24 hex characters everywhere: in URLs, in stored references and in JSON. */
const isValidId = (id) => /^[0-9a-f]{24}$/i.test(String(id));

module.exports = { isValidId };
