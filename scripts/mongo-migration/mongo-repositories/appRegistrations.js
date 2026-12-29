/** App credentials between "connect" and the return from Shopify. They expire after an hour. */
const { collection, oid } = require('./database');

const col = () => collection('shopify_app_registrations');

async function insert(doc) {
    const { insertedId } = await col().insertOne({ ...doc });
    return { ...doc, _id: insertedId };
}
const findById = (id) => col().findOne({ _id: oid(id) });
const remove = (id) => col().deleteOne({ _id: oid(id) });

module.exports = { insert, findById, remove };
