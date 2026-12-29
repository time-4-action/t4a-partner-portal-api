/** The Time 4 Action catalogue (`products`), refreshed from PNV and keyed by `code`. */
const { sql, lock, retryRead } = require('../db');
const { json, texts } = require('../db/table');
const {
    OVERVIEW_FIELDS, FACT_FIELDS, notSwitchedOff, isPublished, isNamed, byName, replaceAiCategory, clearAiCategories
} = require('./productQueries');
const { products: table } = require('../db/tables');

/** Everything that writes several products takes turns, so two writers never wait for each other's rows. */
const WRITERS = table.name;

const listAll = () => table.find();
const listPublished = () => table.find(isPublished());
const listActive = () => table.find(sql`active`);
const listNotSwitchedOff = () => table.find(notSwitchedOff());

const visible = ({ publishedOnly = false } = {}) => (publishedOnly ? isPublished() : sql`true`);

/** A product by its own or a variant's code or token. */
const findByIdentifier = (identifier, options) => table.findOne(sql`${visible(options)} AND (
    code = ${identifier} OR token = ${identifier} OR ${identifier} = ANY(child_codes) OR ${identifier} = ANY(child_tokens)
)`);

/** The product whose own code or EAN is exactly `query`. */
const findByCodeOrEan = (query, options) => table.findOne(sql`${visible(options)} AND (code = ${query} OR ean_code = ${query})`);

/** The product with a variant whose code or EAN is exactly `query`. */
const findByVariantCodeOrEan = (query, options) => table.findOne(
    sql`${visible(options)} AND (${query} = ANY(child_codes) OR ${query} = ANY(child_eans))`
);

/**
 * Products where `query` is part of a code or EAN, or every word of it is part of a name — on the
 * product or on its variants, where each word may sit in a different variant. Ignores case.
 * A product is left at its first missing word.
 */
const search = (query, words, options) => table.find(sql`${visible(options)} AND (
    contains_text(code, ${query}) OR contains_text(ean_code, ${query})
    OR EXISTS (SELECT FROM unnest(child_codes || child_eans) c WHERE contains_text(c, ${query}))
    OR NOT EXISTS (SELECT FROM unnest(${words}::text[]) w WHERE NOT contains_text(product_name, w))
    OR NOT EXISTS (SELECT FROM unnest(${words}::text[]) w WHERE NOT EXISTS (SELECT FROM unnest(child_names) n WHERE contains_text(n, w)))
)`);

/** Name order, for the category overview. */
const listForOverview = () => table.find(notSwitchedOff(), { order: byName(), only: OVERVIEW_FIELDS });

/** The first product by name, for previews. */
const findFirstNamed = () => table.findOne(isNamed(), { order: byName() });

const listByCodes = (codes) => table.find(sql`code = ANY(${texts(codes)})`, { only: FACT_FIELDS });

/** @returns {Promise<Array<Object>|null>} the categories of the first product with this code */
async function findAiCategories(code) {
    const product = await table.findOne(sql`code = ${code}`, { only: ['ai_categories'] });
    return product?.ai_categories ?? null;
}

const listWithoutAiCategory = (exportId) => table.find(sql`NOT ai_set_ids @> ARRAY[${exportId}]::text[]`);

/** Adds categories unless the product already has exactly that entry. */
async function addAiCategories(entries) {
    const byCode = Map.groupBy(entries, (e) => e.code);
    const additions = [...byCode].map(([code, list]) => ({
        code, categories: [...new Map(list.map(({ category }) => [JSON.stringify(category), category])).values()]
    }));
    if (!additions.length) return;
    await sql.begin(async (tx) => {
        await lock(tx, WRITERS);
        await tx`
            UPDATE products AS p SET doc = p.doc || jsonb_build_object('ai_categories', doc_list(p.doc -> 'ai_categories') || (
                SELECT coalesce(jsonb_agg(c ORDER BY n), '[]') FROM jsonb_array_elements(a -> 'categories') WITH ORDINALITY AS added(c, n)
                WHERE NOT EXISTS (SELECT FROM jsonb_array_elements(doc_list(p.doc -> 'ai_categories')) has WHERE has = c)
            ))
            FROM jsonb_array_elements(${json(additions)}) AS a
            WHERE p.id = (SELECT id FROM products WHERE code = doc_text(a -> 'code') ORDER BY seq LIMIT 1)`;
    });
}

/** Every pricelist name in the active catalogue with one VAT rate and its latest start, newest first. */
async function listPricelists() {
    // A catalogue has tens of thousands of entries but few different ones, so those are found first.
    const rows = await retryRead(() => sql`
        WITH lists AS (
            SELECT seq, on_variants, n, l FROM products,
                (VALUES (false, '$.pricelist[*]'::jsonpath), (true, '$.child_products[*].pricelist[*]')) AS source(on_variants, entries),
                jsonb_path_query(doc, entries) WITH ORDINALITY AS p(l, n)
            WHERE active
        ), entries AS (
            SELECT l -> 'name' AS name, l -> 'vat' AS vat, l -> 'valid_from' AS valid_from, min((seq, on_variants, n)) AS place
            FROM lists WHERE l ->> 'name' IS NOT NULL GROUP BY 1, 2, 3
        )
        SELECT jsonb_build_object(
            'name', name,
            'vat', coalesce(nullif((array_agg(vat ORDER BY place))[1], 'null'), '0'),
            'valid_from', coalesce(max(valid_from #>> '{}' COLLATE "C") FILTER (WHERE doc_time(valid_from) IS NOT NULL), max(valid_from #>> '{}' COLLATE "C"))
        ) AS doc
        FROM entries GROUP BY name
        ORDER BY max(doc_time(valid_from)) DESC NULLS LAST, max(valid_from #>> '{}' COLLATE "C") DESC NULLS LAST, min(place)`);
    return rows.map((r) => table.read(r.doc));
}

/** Switches off every product missing from the given codes. @returns {Promise<number>} */
async function deactivateMissing(codes) {
    return sql.begin(async (tx) => {
        await lock(tx, WRITERS);
        return table.updateCount(
            sql`(code IS NULL OR code <> ALL(${texts(codes)})) AND ${notSwitchedOff()}`, { active: false, updatedAt: new Date() }, { db: tx }
        );
    });
}

/** Writes the given fields by `code`; other stored fields stay. @returns {Promise<{created:number, updated:number}>} */
const upsertByCode = (docs) => table.writeByKey(docs.map((doc) => ({
    key: doc.code, set: { ...doc, active: true, updatedAt: new Date() }, defaults: { createdAt: new Date() }
})), { column: 'code', subject: WRITERS });

module.exports = {
    listAll, listPublished, listActive, listNotSwitchedOff, findByIdentifier, findByCodeOrEan, findByVariantCodeOrEan, search,
    listForOverview, findFirstNamed, listByCodes, findAiCategories, listWithoutAiCategory, addAiCategories, listPricelists,
    deactivateMissing, upsertByCode,
    replaceAiCategory: (id, exportId, category) => replaceAiCategory(table, id, exportId, category),
    clearAiCategories: (exportId) => clearAiCategories(table, exportId)
};
