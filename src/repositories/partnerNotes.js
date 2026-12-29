/** Notes the admin portal keeps about a partner. */
const { collection, oid } = require('./database');

const col = () => collection('partner_notes');

const list = (ownerSub) => col().find({ ownerSub }).sort({ createdAt: -1 }).toArray();

async function insert(doc) {
    const { insertedId } = await col().insertOne({ ...doc });
    return { ...doc, _id: insertedId };
}

/** @returns {Promise<boolean>} */
async function remove(ownerSub, id) {
    const res = await col().deleteOne({ _id: oid(id), ownerSub });
    return res.deletedCount > 0;
}

module.exports = { list, insert, remove };
