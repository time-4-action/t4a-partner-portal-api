/** Category sets for AI categorisation (stored as `exports`). */
const { collection, oid } = require('./database');

const col = () => collection('exports');

const list = () => col().find({}).toArray();
const listAiEnabled = () => col().find({ aiCategorizationEnabled: true }).toArray();
const findById = (id) => col().findOne({ _id: oid(id) });

async function insert(doc) {
    const { insertedId } = await col().insertOne({ ...doc });
    return { _id: insertedId, ...doc };
}

/** @returns {Promise<Object|null>} the changed document */
const update = (id, fields) => col().findOneAndUpdate({ _id: oid(id) }, { $set: fields }, { returnDocument: 'after' });

async function remove(id) {
    const res = await col().deleteOne({ _id: oid(id) });
    return res.deletedCount;
}

module.exports = { list, listAiEnabled, findById, insert, update, remove };
