const { test } = require('node:test');
const assert = require('node:assert/strict');
const { reset } = require('../scripts/lib/throwawayDb');

test('the smoke tests only empty a local database that is named for it', async () => {
    const before = process.env.DATABASE_URL;
    try {
        for (const [url, reason] of [
            ['postgres://u:p@127.0.0.1:1/export_api', /does not end in _smoke or _test/],
            ['postgres://u:p@localhost:1/postgres', /does not end in _smoke or _test/],
            ['postgres://u:p@localhost:1/', /does not end in _smoke or _test/],
            ['postgres://u:p@localhost:1/smoke_export', /does not end in _smoke or _test/],
            ['postgres://u:p@db.example.com:1/sources_smoke', /not a local one/]
        ]) {
            process.env.DATABASE_URL = url;
            await assert.rejects(reset(), reason, url);
        }
    } finally {
        if (before === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = before;
    }
});
