'use strict';

// @neo lists what working sessions left behind — agent scratch, root logs,
// tool caches — and removes only what the owner names. Work in git, recent
// files, aioson's own runtime and what the owner keeps are never on the list.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { measureStorage, HEAVY_PATH_BYTES } = require('../src/lib/storage-footprint');
const { RUNTIME_OWNED, RUNTIME_STORE } = require('../src/lib/project-leftovers');
const { parseRetainedPaths } = require('../src/lib/hygiene-retention');
const { runStorageTriage } = require('../src/commands/storage-triage');

const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };
const DAY = 86400000;

let scratch;
let previousBackups;

test.beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-leftovers-'));
  previousBackups = process.env.AIOSON_BACKUPS_DIR;
  process.env.AIOSON_BACKUPS_DIR = path.join(scratch, 'home-backups');
});

test.afterEach(() => {
  if (previousBackups === undefined) delete process.env.AIOSON_BACKUPS_DIR;
  else process.env.AIOSON_BACKUPS_DIR = previousBackups;
  fs.rmSync(scratch, RM);
});

function write(dir, rel, { days = 30, content = 'x'.repeat(2048) } = {}) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  const when = new Date(Date.now() - days * DAY);
  fs.utimesSync(file, when, when);
  return file;
}

function exists(dir, rel) {
  return fs.existsSync(path.join(dir, rel));
}

function project() {
  const dir = path.join(scratch, 'proj');
  fs.mkdirSync(dir);
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  write(dir, '.gitignore', { content: '/*.log\ncoverage/\ntest-results/\nnode_modules/\ndist/\n.aioson/runtime/\n.aioson/tmp/\n' });
  write(dir, '.aioson/context/project.context.md', { content: '---\nproject_name: proj\n---\n' });
  write(dir, 'src/app.js');
  write(dir, 'versioned.log');
  git('add', '-f', '-A');
  git('commit', '-q', '-m', 'init');
  // What sessions leave.
  write(dir, '.aioson/runtime/qa-round-7/list.png');
  write(dir, '.aioson/runtime/qa-round-7/trace/a.json');
  write(dir, '.aioson/runtime/inbox-tests.log');
  write(dir, '.aioson/tmp/profile/Default/Cookies');
  write(dir, 'typecheck.log');
  write(dir, 'coverage/index.html');
  write(dir, 'packages/web/test-results/trace.json');
  // What is not a leftover.
  write(dir, '.aioson/runtime/qa-dev-cycle.json');
  write(dir, '.aioson/runtime/browser-state/owner.json');
  write(dir, '.aioson/runtime/aios.sqlite', { content: '' });
  write(dir, '.aioson/runtime/qa-round-8/list.png', { days: 2 });
  write(dir, 'e2e.log', { days: 0 });
  write(dir, 'dist/index.js');
  write(dir, 'node_modules/pkg/coverage/index.html');
  write(dir, 'debug-notes.md');
  return dir;
}

function groups(dir) {
  const report = measureStorage(dir);
  return Object.fromEntries(report.findings.filter((item) => item.entries).map((item) => [item.kind, item.entries.map((entry) => entry.path).sort()]));
}

const LEFTOVERS = {
  agent_scratch: ['.aioson/runtime/inbox-tests.log', '.aioson/runtime/qa-round-7', '.aioson/tmp/profile'],
  root_logs: ['typecheck.log'],
  tool_caches: ['coverage', 'packages/web/test-results']
};

test('leftovers are grouped with their paths; work, recent files and aioson\'s own runtime are not listed', () => {
  const dir = project();
  assert.deepEqual(groups(dir), LEFTOVERS);
  const report = measureStorage(dir);
  for (const item of report.findings.filter((entry) => entry.entries)) {
    assert.equal(item.decides, 'owner');
    assert.equal(item.command, `aioson storage:triage . --remove=${item.path}`);
  }
  assert.deepEqual(measureStorage(dir, { leftovers: false }).findings.filter((item) => item.entries), []);
});

test('a group or one path of it goes only when named, and nothing else is touched', async () => {
  const dir = project();
  const out = [];
  const logger = { log: (line) => out.push(String(line)), error() {}, warn() {} };
  await runStorageTriage({ args: [dir], options: { apply: true }, logger });
  assert.deepEqual(groups(dir), LEFTOVERS, '--apply never removes an owner group');
  await runStorageTriage({ args: [dir], options: { remove: 'agent-scratch', 'dry-run': true }, logger });
  assert.deepEqual(groups(dir), LEFTOVERS, 'a preview removes nothing');

  const one = await runStorageTriage({ args: [dir], options: { remove: '.aioson/runtime/inbox-tests.log', json: true } });
  assert.equal(one.ok, true, JSON.stringify(one));
  assert.equal(exists(dir, '.aioson/runtime/inbox-tests.log'), false);
  assert.equal(exists(dir, '.aioson/runtime/qa-round-7/list.png'), true, 'the rest of the group stays');

  const all = await runStorageTriage({ args: [dir], options: { remove: 'agent-scratch,root-logs,tool-caches', json: true } });
  assert.equal(all.ok, true, JSON.stringify(all.steps));
  assert.deepEqual(groups(dir), {});
  for (const rel of ['src/app.js', 'versioned.log', 'e2e.log', 'debug-notes.md', 'dist/index.js', 'node_modules/pkg/coverage/index.html',
    '.aioson/runtime/qa-dev-cycle.json', '.aioson/runtime/browser-state/owner.json', '.aioson/runtime/aios.sqlite', '.aioson/runtime/qa-round-8/list.png']) {
    assert.equal(exists(dir, rel), true, `${rel} stays`);
  }
  const refused = await runStorageTriage({ args: [dir], options: { remove: 'src', json: true } });
  assert.equal(refused.reason, 'removal_refused');
  assert.equal(exists(dir, 'src/app.js'), true);
});

test('a path the owner keeps leaves its group, so removing the group spares it', async () => {
  const dir = project();
  write(dir, '.aioson/context/hygiene-retention.md', {
    content: '| Path | Status | Reason | Date |\n|---|---|---|---|\n| .aioson/runtime/qa-round-7 | retained | reused by the next round | 2026-12-31 |\n| typecheck.log | retained | baseline | 2026-12-31 |\n'
  });
  assert.deepEqual(groups(dir), {
    agent_scratch: ['.aioson/runtime/inbox-tests.log', '.aioson/tmp/profile'],
    tool_caches: LEFTOVERS.tool_caches
  });
  await runStorageTriage({ args: [dir], options: { remove: 'agent-scratch', json: true } });
  assert.equal(exists(dir, '.aioson/runtime/qa-round-7/list.png'), true);
  assert.equal(exists(dir, '.aioson/tmp/profile'), false);
  assert.deepEqual([...parseRetainedPaths('| Path | Status |\n|---|---|\n| src/x.md | pending |')], [], 'only a retained row keeps a path outside .aioson');
});

test('a temporary file a dead process left in the context store is mechanical; a fresh one is not touched', async () => {
  const dir = project();
  write(dir, '.aioson/context/execution-state-orders.json.4120.abc.tmp');
  write(dir, '.aioson/context/features.md.4121.def.tmp', { days: 0 });
  const result = await runStorageTriage({ args: [dir], options: { apply: true, json: true } });
  assert.deepEqual(result.steps.map((step) => [step.kind, step.ok, step.files]), [['store_temp', true, 1]]);
  assert.equal(exists(dir, '.aioson/context/execution-state-orders.json.4120.abc.tmp'), false);
  assert.equal(exists(dir, '.aioson/context/features.md.4121.def.tmp'), true);
});

test('scratch heavy enough to be listed by itself is not counted twice', () => {
  const dir = project();
  const heavy = write(dir, '.aioson/runtime/scratch-db/data.bin');
  fs.truncateSync(heavy, HEAVY_PATH_BYTES + 1024);
  const report = measureStorage(dir, { now: Date.now() + 30 * DAY });
  assert.ok(report.findings.some((item) => item.kind === 'heavy_path' && item.path === '.aioson/runtime/scratch-db'));
  assert.equal(report.findings.find((item) => item.kind === 'agent_scratch').entries.some((entry) => entry.path.includes('scratch-db')), false);
});

test('every name aioson writes under .aioson/runtime/ is known, so none is offered as agent scratch', () => {
  const root = path.resolve(__dirname, '..', 'src');
  const named = new Set();
  const read = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) read(file);
      else if (/\.(?:c|m)?js$/.test(entry.name)) {
        const text = fs.readFileSync(file, 'utf8');
        for (const match of text.matchAll(/'\.aioson', 'runtime', '([\w.-]+)'|\.aioson\/runtime\/([\w-][\w.-]*|\.sessions)|runtimeDir, '([\w.-]+)'/g)) named.add(match[1] || match[2] || match[3]);
      }
    }
  };
  read(root);
  assert.ok(named.size > 15, `the scan reads the source (${named.size} names)`);
  // Example paths in comments and help, never written by aioson.
  const examples = new Set(['scratch-db']);
  const unknown = [...named].filter((name) => !RUNTIME_OWNED.has(name) && !RUNTIME_STORE.test(name) && !examples.has(name));
  assert.deepEqual(unknown, [], 'add the new runtime name to RUNTIME_OWNED in src/lib/project-leftovers.js');
});
