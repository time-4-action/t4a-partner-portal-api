/** Progress of AI categorisation runs, one row per run key, and the log of model usage. */
const { sql } = require('../db');
const { ai_categorization_runs: table, ai_analytics: usage } = require('../db/tables');

const setProgress = (runKey, fields) => table.writeByKey(
    [{ key: runKey, set: { ...fields, exportId: runKey } }], { column: 'export_id', subject: `${table.name}:${runKey}` }
);

async function find(runKey) {
    const run = await table.findOne(sql`export_id = ${runKey}`);
    if (!run) return null;
    const { _id, ...fields } = run;
    return fields;
}

/** @returns {Promise<number>} runs changed */
const failRunning = (error) => table.updateCount(sql`status = 'running'`, { status: 'failed', error, updatedAt: new Date() });

module.exports = { setProgress, find, failRunning, logUsage: usage.insert };
