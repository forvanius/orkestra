// node --test tests/version.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), path = require('path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('every place that names the current version agrees with plugin.json', () => {
  const { version } = JSON.parse(read('.claude-plugin/plugin.json')), quoted = '`' + version + '`';
  assert.strictEqual(JSON.parse(read('.claude-plugin/marketplace.json')).plugins[0].version, version);
  for (const f of ['README.md', 'README.tr.md']) {
    assert.ok(read(f).includes('MIT · ' + quoted), f + ': header');
    assert.ok(read(f).includes('\n' + quoted + '. '), f + ': status');
  }
  assert.ok(read('skills/orkestra/references/history.md').includes('- **' + version + ':**'), 'history.md: entry');
});
