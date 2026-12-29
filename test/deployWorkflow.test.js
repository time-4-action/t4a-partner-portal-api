const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('the deploy prints the state of the container and never its log', () => {
    const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/deploy.yml'), 'utf8');
    assert.doesNotMatch(workflow, /(compose|docker|container) logs/);
    assert.match(workflow, /docker inspect --format 'status=/);
});
