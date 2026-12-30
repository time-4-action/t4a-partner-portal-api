const { sql, lock, withoutTimeLimit, retryRead } = require('./index');
const { encode, reader, columnText } = require('./document');
const { newId } = require('../utils/ids');

/** Rows per statement when a whole catalogue is written. */
const CHUNK = 500;

/** A value as a jsonb parameter. */
const json = (value) => sql`${encode(value)}::text::jsonb`;

/** `doc` with the fields written over it. A name like `health.lastError` changes one field inside `health`. */
function withFields(doc, fields) {
    const own = {};
    const inside = {};
    for (const [name, value] of Object.entries(fields)) {
        const [parent, child, ...deeper] = name.split('.');
        if (deeper.length) throw new Error(`Field ${name} is nested too deeply`);
        if (child === undefined) own[parent] = value;
        else (inside[parent] ??= {})[child] = value;
    }
    let result = sql`(${doc} || ${json(own)})`;
    for (const [parent, patch] of Object.entries(inside)) result = sql`doc_merge(${result}, ${parent}, ${json(patch)})`;
    return result;
}

/**
 * One table of documents. `doc` holds the whole document except its id, so a missing field stays
 * different from null; the columns used in conditions are generated from it (see migrations.js).
 * Without an order, rows come in the order they were created.
 * @param {string} name
 * @param {string[]} dates keys that hold dates, at any depth
 */
function defineTable(name, dates = []) {
    const read = reader(dates);
    const decode = (row) => ({ _id: row.id, ...read(row.doc) });

    /** A write of its own is a transaction, so it can wait for the database and is stored once. */
    const write = (db, run) => (db === sql ? sql.begin(run) : run(db));

    const table = {
        name,
        read,

        /** @param only return just these fields */
        async find(where = sql`true`, { order = sql`seq`, limit, only, db = sql } = {}) {
            const read = () => db`
                SELECT id, ${only ? sql`doc_pick(doc, ${only}::text[])` : sql`doc`} AS doc
                FROM ${sql(name)} WHERE ${where} ORDER BY ${order} ${limit === undefined ? sql`` : sql`LIMIT ${limit}`}`;
            // A transaction is lost with its connection, so only a read of its own can run again.
            return (await (db === sql ? retryRead(read) : read())).map(decode);
        },

        async findOne(where, options = {}) {
            const [doc] = await table.find(where, { ...options, limit: 1 });
            return doc ?? null;
        },

        findById: (id) => table.findOne(sql`id = ${String(id).toLowerCase()}`),

        /** @returns {Promise<Object>} the document with its new id */
        async insert({ _id = newId(), ...doc }, { db = sql } = {}) {
            await write(db, (tx) => tx`INSERT INTO ${sql(name)} (id, doc) VALUES (${_id}, ${json(doc)})`);
            return { ...doc, _id };
        },

        /** @returns {Promise<number>} rows created */
        async insertMany(docs, { db = sql } = {}) {
            for (let i = 0; i < docs.length; i += CHUNK) {
                const rows = docs.slice(i, i + CHUNK).map(({ _id = newId(), ...doc }) => ({ id: _id, doc }));
                await write(db, (tx) => tx`
                    INSERT INTO ${sql(name)} (id, doc)
                    SELECT e->>'id', e->'doc' FROM jsonb_array_elements(${json(rows)}) WITH ORDINALITY AS t(e, n) ORDER BY n`);
            }
            return docs.length;
        },

        /** Changes every matching row. `fields` may use dotted names. @returns {Promise<Object[]>} the changed documents */
        async update(where, fields, { db = sql } = {}) {
            const rows = await write(db, (tx) => tx`UPDATE ${sql(name)} SET doc = ${withFields(sql`doc`, fields)} WHERE ${where} RETURNING id, doc`);
            return rows.map(decode);
        },

        /** @returns {Promise<Object|null>} the changed document */
        async updateById(id, fields, options) {
            const [doc] = await table.update(sql`id = ${String(id).toLowerCase()}`, fields, options);
            return doc ?? null;
        },

        /** Like `update` for many rows, without reading them back. @returns {Promise<number>} rows changed */
        async updateCount(where, fields, { db = sql } = {}) {
            const { count } = await write(db, (tx) => tx`UPDATE ${sql(name)} SET doc = ${withFields(sql`doc`, fields)} WHERE ${where}`);
            return count;
        },

        /** @returns {Promise<string[]>} ids of the deleted rows */
        async remove(where, { db = sql } = {}) {
            const rows = await write(db, (tx) => tx`DELETE FROM ${sql(name)} WHERE ${where} RETURNING id`);
            return rows.map((r) => r.id);
        },

        /**
         * Writes many documents by a key that need not be unique in the table: the first row with the
         * key is changed (other stored fields stay), and an unknown key creates a row unless
         * `insert` is false. The same key twice counts twice; the later fields win.
         * Callers with the same `subject` take turns, so two of them never create the same key.
         * @param {{key: *, set: Object, defaults?: Object}[]} entries `defaults` only apply to a new row
         * @param {{column: string, within?: Object, subject: string, insert?: boolean, timeLimit?: boolean}} options
         * @returns {Promise<{created: number, updated: number}>}
         */
        async writeByKey(entries, { column, within = sql`true`, subject, insert = true, timeLimit = true }) {
            const byKey = new Map();
            for (const { key: value, set, defaults } of entries) {
                const key = columnText(value);
                const seen = byKey.get(key);
                byKey.set(key, { key, set: { ...seen?.set, ...set }, defaults: seen?.defaults ?? defaults, times: (seen?.times ?? 0) + 1 });
            }
            const all = [...byKey.values()];
            let created = 0;
            let updated = 0;
            for (let i = 0; i < all.length; i += CHUNK) {
                const chunk = all.slice(i, i + CHUNK);
                const { fresh, known } = await sql.begin(async (tx) => {
                    if (!timeLimit) await withoutTimeLimit(tx);
                    await lock(tx, subject);
                    const keys = chunk.map((c) => c.key).filter((k) => k !== null);
                    const stored = await tx`
                        SELECT DISTINCT ON (${sql(column)}) id, ${sql(column)} AS key FROM ${sql(name)}
                        WHERE ${within} AND (${sql(column)} = ANY(${keys}::text[]) ${keys.length < chunk.length ? sql`OR ${sql(column)} IS NULL` : sql``})
                        ORDER BY ${sql(column)}, seq`;
                    const idOf = new Map(stored.map((r) => [r.key, r.id]));
                    const changes = chunk.filter((c) => idOf.has(c.key)).map((c) => ({ id: idOf.get(c.key), doc: c.set }));
                    const unknown = insert ? chunk.filter((c) => !idOf.has(c.key)) : [];
                    if (changes.length) {
                        await tx`
                            UPDATE ${sql(name)} AS t SET doc = t.doc || (e->'doc')
                            FROM jsonb_array_elements(${json(changes)}) AS e WHERE t.id = e->>'id'`;
                    }
                    await table.insertMany(unknown.map((c) => ({ ...c.defaults, ...c.set })), { db: tx });
                    return { fresh: unknown.length, known: chunk.reduce((n, c) => n + (idOf.has(c.key) ? c.times : insert ? c.times - 1 : 0), 0) };
                });
                created += fresh;
                updated += known;
            }
            return { created, updated };
        }
    };
    return table;
}

/** Several values to compare a text column with: `code = ANY(${texts(codes)})`. */
const texts = (values) => sql`${values.map(columnText)}::text[]`;

module.exports = { defineTable, json, texts, withFields };
