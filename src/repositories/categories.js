/** The categories inside a category set. */
const { sql } = require('../db');
const { categories: table } = require('../db/tables');

const inSet = (exportId) => sql`export_id = ${exportId}`;

const listBySet = (exportId) => table.find(inSet(exportId));
const listBySetInLabelOrder = (exportId) => table.find(inSet(exportId), { order: sql`label NULLS FIRST, seq` });

module.exports = {
    list: () => table.find(),
    listBySet,
    listBySetInLabelOrder,
    insert: table.insert,
    insertMany: (docs) => table.insertMany(docs),
    updateLabel: (id, label) => table.updateById(id, { label }),
    remove: async (id) => (await table.remove(sql`id = ${String(id).toLowerCase()}`)).length,
    removeBySet: async (exportId) => (await table.remove(inSet(exportId))).length
};
