/** A proxy in front of the test database that can fail in the ways a database, its container or the network does. */
const net = require('node:net');

/** Puts itself into DATABASE_URL. Start it after `backend.start()` and before anything opens the pool. */
async function startProxy() {
    const target = new URL(process.env.DATABASE_URL);
    const [serverPort, host] = [Number(target.port), target.hostname];
    const pairs = new Set();
    let paused = false;
    let armed = null;

    const server = net.createServer((client) => {
        const upstream = net.connect(serverPort, host);
        const pair = { client, upstream, doomed: false };
        pairs.add(pair);
        for (const s of [client, upstream]) {
            s.on('error', () => {});
            s.on('close', () => { if (pair.orphan) return; pairs.delete(pair); client.destroy(); upstream.destroy(); });
        }
        client.on('data', (data) => {
            if (armed && /\bcommit\b/i.test(data.toString('latin1'))) {
                pair[armed] = true;
                armed = null;
                if (pair.orphan) { client.destroy(); return; }
            }
            upstream.write(data);
        });
        upstream.on('data', (data) => { if (pair.doomed) client.destroy(); else client.write(data); });
        if (paused) { client.pause(); upstream.pause(); }
    });
    const listen = (port) => new Promise((resolve) => { server.listen(port, '127.0.0.1', () => resolve(server.address().port)); });
    const port = await listen(0);
    target.port = String(port);
    process.env.DATABASE_URL = target.href;

    /** Cuts every open connection, as a restart of the database or the network would. */
    const cut = () => { for (const { client, upstream } of pairs) { client.destroy(); upstream.destroy(); } };
    const hold = (now) => {
        paused = now;
        for (const { client, upstream } of pairs) for (const s of [client, upstream]) if (now) s.pause(); else s.resume();
    };
    return {
        cut,
        /** Connections are refused until `comeBack`. */
        goAway() { if (server.listening) server.close(); cut(); },
        comeBack: async () => { if (!server.listening) await listen(port); },
        /** Connections stay open and nothing answers, as in a paused container. */
        pause: () => hold(true),
        resume: () => hold(false),
        /** The next COMMIT reaches the database, but its answer does not come back. */
        loseNextCommit: () => { armed = 'doomed'; },
        /** The next COMMIT never reaches the database, which goes on waiting for it. */
        holdBackNextCommit: () => { armed = 'orphan'; },
        disarm: () => { armed = null; },
        close() { server.close(); cut(); }
    };
}

module.exports = { startProxy };
