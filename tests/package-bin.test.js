'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const pkg = require('../package.json');

test('package exposes both aios and aioson CLI bins', () => {
  assert.equal(pkg.bin.aios, 'bin/aioson.js');
  assert.equal(pkg.bin['aioson'], 'bin/aioson.js');
});

test('package bounds Node test concurrency for subprocess-heavy Windows runs', () => {
  assert.equal(
    pkg.scripts.test,
    'node --require ./tests/setup/windows-fs-retries.js --test --test-concurrency=8 --test-timeout=300000 --test-force-exit'
  );
});

// A test that waits forever (a paste prompt on the runner's stdin under CI=true)
// held two CI runs until the job's 45-minute limit, naming nothing. A per-test
// limit alone does not end such a file: its open stdin keeps the process alive.
// Together the limit fails the test by name and force-exit ends the file.
test('a hung test fails by name in minutes instead of holding the whole suite', () => {
  assert.match(pkg.scripts.test, /--test-timeout=\d+/);
  assert.ok(Number(pkg.scripts.test.match(/--test-timeout=(\d+)/)[1]) <= 600000, 'at most 10 minutes per test');
  assert.match(pkg.scripts.test, /--test-force-exit\b/);
});
