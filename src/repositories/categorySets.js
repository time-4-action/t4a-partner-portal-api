/** Category sets for AI categorisation (stored as `exports`). */
const { sql } = require('../db');
const { exports: table } = require('../db/tables');


module.exports = {
    list: () => table.find(),
    listAiEnabled: () => table.find(sql`ai_enabled`),
    findById: table.findById,
    insert: table.insert,
    update: table.updateById,
    remove: async (id) => (await table.remove(sql`id = ${String(id).toLowerCase()}`)).length
};
