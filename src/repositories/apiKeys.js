/** API keys sit in the list `apiKeys` of what they open: an export configuration or a store connection. */
const { sql } = require('../db');
const { json } = require('../db/table');

/** @returns the three key operations for a table */
const apiKeysOf = (table) => ({
    /** @returns {Promise<boolean>} whether the owner exists */
    async addApiKey(id, key) {
        const { count } = await sql.begin((tx) => tx`
            UPDATE ${sql(table.name)} SET doc = doc_push(doc, 'apiKeys', ${json(key)}) WHERE id = ${String(id).toLowerCase()}`);
        return count > 0;
    },

    /** @returns {Promise<boolean>} whether the key exists */
    async updateApiKey(id, keyId, fields) {
        const { count } = await sql.begin((tx) => tx`
            UPDATE ${sql(table.name)} SET doc = doc_set_element(doc, 'apiKeys', ${json({ keyId })}, ${json(fields)})
            WHERE id = ${String(id).toLowerCase()} AND doc -> 'apiKeys' @> ${json([{ keyId }])}`);
        return count > 0;
    },

    findByActiveKeyHash: (keyHash) => table.findOne(sql`doc -> 'apiKeys' @> ${json([{ keyHash, isActive: true }])}`)
});

module.exports = { apiKeysOf };
