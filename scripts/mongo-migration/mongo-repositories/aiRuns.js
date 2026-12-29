/** Progress of AI categorisation runs, one row per run key, and the log of model usage. */
const { collection } = require('./database');

const col = () => collection('ai_categorization_runs');

const setProgress = (runKey, fields) => col().updateOne({ exportId: runKey }, { $set: fields }, { upsert: true });
const find = (runKey) => col().findOne({ exportId: runKey }, { projection: { _id: 0 } });

/** @returns {Promise<number>} runs changed */
async function failRunning(error) {
    const res = await col().updateMany({ status: 'running' }, { $set: { status: 'failed', error, updatedAt: new Date() } });
    return res.modifiedCount || 0;
}

const logUsage = (doc) => collection('aiAnalytics').insertOne({ ...doc });

module.exports = { setProgress, find, failRunning, logUsage };
