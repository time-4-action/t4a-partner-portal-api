const { sql, migrate } = require('../../src/db');

/**
 * Empties the database for a smoke test. Refuses anything but a local one whose name ends in `_smoke`
 * or `_test`: a local address can also be a tunnel to a server.
 */
async function reset() {
    const { hostname, pathname } = new URL(process.env.DATABASE_URL);
    const name = decodeURIComponent(pathname.slice(1));
    if (!/_(smoke|test)$/.test(name)) throw new Error(`This deletes the database; the name "${name}" does not end in _smoke or _test`);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) throw new Error(`This deletes the database; ${hostname} is not a local one`);
    await sql`DROP SCHEMA public CASCADE`;
    await sql`CREATE SCHEMA public`;
    await migrate();
}

module.exports = { reset };
