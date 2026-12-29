const { sql, migrate } = require('../../src/db');

/** Empties the database for a smoke test. Refuses anything but a local one. */
async function reset() {
    const { hostname } = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) throw new Error(`This deletes the database; ${hostname} is not a local one`);
    await sql`DROP SCHEMA public CASCADE`;
    await sql`CREATE SCHEMA public`;
    await migrate();
}

module.exports = { reset };
