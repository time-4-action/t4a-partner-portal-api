/** The categories inside a category set. */
const { collection, oid } = require('./database');

const col = () => collection('categories');

const list = () => col().find({}).toArray();
const listBySet = (exportId) => col().find({ exportId }).toArray();
const listBySetInLabelOrder = (exportId) => col().find({ exportId }).sort({ label: 1 }).toArray();

async function insert(doc) {
    const { insertedId } = await col().insertOne({ ...doc });
    return { _id: insertedId, ...doc };
}

async function insertMany(docs) {
    const res = await col().insertMany(docs.map((d) => ({ ...d })));
    return res.insertedCount;
}

const updateLabel = (id, label) => col().findOneAndUpdate({ _id: oid(id) }, { $set: { label } }, { returnDocument: 'after' });

async function remove(id) {
    const res = await col().deleteOne({ _id: oid(id) });
    return res.deletedCount;
}

async function removeBySet(exportId) {
    const res = await col().deleteMany({ exportId });
    return res.deletedCount;
}

module.exports = { list, listBySet, listBySetInLabelOrder, insert, insertMany, updateLabel, remove, removeBySet };
