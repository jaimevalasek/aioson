'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { analyzeSquadExecutors } = require('../src/lib/squad-executor-lint');

test('the executor lint finds a prompt a Windows-scaffolded manifest names with backslashes', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-exec-lint-'));
  try {
    const agents = path.join(root, '.aioson', 'squads', 'shop', 'agents');
    fs.mkdirSync(agents, { recursive: true });
    fs.writeFileSync(path.join(agents, 'attendant.md'), '# Attendant\n\n## Mission\nAnswer the customer.\n');
    const manifest = { executors: [{ slug: 'attendant', file: '.aioson\\squads/shop/agents/attendant.md' }] };
    const result = analyzeSquadExecutors({ targetDir: root, slug: 'shop', manifest });
    const [executor] = result.executors;
    assert.equal(executor.slug, 'attendant');
    assert.equal(executor.file, '.aioson/squads/shop/agents/attendant.md');
    assert.notEqual(executor.missing, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
