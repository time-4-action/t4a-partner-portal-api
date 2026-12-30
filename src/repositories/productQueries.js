/** What the catalogue and the feed products have in common. */
const { sql, lock } = require('../db');
const { json } = require('../db/table');

const OVERVIEW_FIELDS = ['code', 'token', 'product_name', 'ai_categories'];
const FACT_FIELDS = ['code', 'product_name', 'vendor', 'categories', 'tags', 'detailed_description', 'ai_categories'];

/** `active` was not always written, so "not switched off" and "active" are different questions. */
const notSwitchedOff = () => sql`active IS DISTINCT FROM false`;
const isPublished = () => sql`active IS DISTINCT FROM false AND published`;
const isNamed = () => sql`active IS DISTINCT FROM false AND product_name <> ''`;
const byName = () => sql`product_name NULLS FIRST, seq`;

/**
 * Replaces the product's category in one category set; `category` null only removes it.
 * @returns {Promise<Object|null>} `_id`, `code` and `ai_categories`, or null when there is no such product
 */
async function replaceAiCategory(table, id, exportId, category, where = sql`true`) {
    const without = sql`doc_pull(doc, 'ai_categories', ${json({ exportId })})`;
    const [row] = await sql.begin((tx) => tx`
        UPDATE ${sql(table.name)} SET doc = ${category ? sql`doc_push(${without}, 'ai_categories', ${json(category)})` : without}
        WHERE id = ${String(id).toLowerCase()} AND ${where} RETURNING id, doc_pick(doc, ${['code', 'ai_categories']}::text[]) AS doc`);
    return row ? { _id: row.id, ...table.read(row.doc) } : null;
}

/** Removes one category set from every product. @returns {Promise<number>} products changed */
async function clearAiCategories(table, exportId, where = sql`true`) {
    return sql.begin(async (tx) => {
        await lock(tx, table.name);
        const { count } = await tx`
            UPDATE ${sql(table.name)} SET doc = doc_pull(doc, 'ai_categories', ${json({ exportId })})
            WHERE ai_set_ids @> ARRAY[${exportId}]::text[] AND ${where}`;
        return count;
    });
}

module.exports = { OVERVIEW_FIELDS, FACT_FIELDS, notSwitchedOff, isPublished, isNamed, byName, replaceAiCategory, clearAiCategories };
