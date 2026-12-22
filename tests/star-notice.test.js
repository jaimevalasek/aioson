'use strict';

// The invitation to star the repository: when it is due, who it is for, and
// that the real commands print it last, once.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createTranslator } = require('../src/i18n');
const { applyChoice } = require('../src/lib/outcomes/feedback');
const { showStarNotice, REPOSITORY_URL, MIN_GAP_MS, MAX_SHOWN } = require('../src/lib/star-notice');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');
const NOW = Date.parse('2026-12-22T12:00:00.000Z');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-star-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function statePath(home) {
  return path.join(home, '.aioson', 'star-notice.json');
}

/** One run of the notice for `home`: whether it showed, and what it printed. */
function show(home, overrides = {}) {
  const lines = [];
  const shown = showStarNotice({
    event: 'update',
    logger: { log: (line) => lines.push(String(line)) },
    t: createTranslator(overrides.locale || 'en').t,
    env: {},
    home,
    now: NOW,
    stdout: { isTTY: true },
    ...overrides
  });
  return { shown, text: lines.join('\n') };
}

test('the first install shows the repository address, and another install does not repeat it', (t) => {
  const home = tempDir(t);
  const first = show(home, { event: 'install' });
  assert.equal(first.shown, true);
  assert.ok(first.text.includes(REPOSITORY_URL));
  const second = show(home, { event: 'install', now: NOW + 10 * MIN_GAP_MS });
  assert.deepEqual(second, { shown: false, text: '' });
});

test('someone who already used aioson sees it on the first update, and then only after the gap', (t) => {
  const home = tempDir(t);
  assert.equal(show(home).shown, true);
  assert.equal(show(home, { now: NOW + MIN_GAP_MS - 1 }).shown, false);
  assert.equal(show(home, { now: NOW + MIN_GAP_MS }).shown, true);
});

test('it stops for good after the last allowed time', (t) => {
  const home = tempDir(t);
  const results = Array.from({ length: MAX_SHOWN + 3 }, (_, i) => show(home, { now: NOW + i * MIN_GAP_MS }).shown);
  assert.equal(results.filter(Boolean).length, MAX_SHOWN);
  assert.deepEqual(results.slice(MAX_SHOWN), [false, false, false]);
});

test('a run no person reads prints nothing and does not spend the invitation', (t) => {
  const home = tempDir(t);
  const silent = {
    'piped output': { stdout: { isTTY: false } },
    'json output': { options: { json: true } },
    'dry run': { options: { 'dry-run': true } },
    'build job': { env: { GITHUB_ACTIONS: 'true' } },
    'test run': { env: { NODE_TEST_CONTEXT: 'child-v8' } },
    'AI session': { env: { CLAUDE_CODE_SESSION_ID: 'a1b2c3d4-0000-4000-8000-000000000000' } },
    'invitations off on the machine': { env: { AIOSON_FEEDBACK: 'off' } }
  };
  for (const [name, overrides] of Object.entries(silent)) {
    assert.deepEqual(show(home, overrides), { shown: false, text: '' }, name);
    assert.equal(fs.existsSync(statePath(home)), false, name);
  }
  assert.equal(show(home).shown, true);
});

test('whoever asked not to be invited any more is not invited here either', (t) => {
  const home = tempDir(t);
  applyChoice({ choice: 'never', home, now: NOW });
  assert.equal(show(home).shown, false);
  applyChoice({ choice: 'on', home, now: NOW });
  assert.equal(show(home).shown, true);
});

test('a damaged count starts over, and one that cannot be saved prints nothing', (t) => {
  const damaged = tempDir(t);
  fs.mkdirSync(path.dirname(statePath(damaged)), { recursive: true });
  fs.writeFileSync(statePath(damaged), '{ not json');
  assert.equal(show(damaged).shown, true);
  assert.equal(JSON.parse(fs.readFileSync(statePath(damaged), 'utf8')).shown, 1);

  const blocked = tempDir(t);
  fs.writeFileSync(path.join(blocked, '.aioson'), 'a file where the folder should be');
  assert.deepEqual(show(blocked), { shown: false, text: '' });
});

test('every language has its own text', (t) => {
  const texts = ['en', 'pt-BR', 'es', 'fr'].map((locale) => show(tempDir(t), { locale }).text);
  assert.equal(new Set(texts).size, 4);
  for (const text of texts) assert.ok(text.includes(REPOSITORY_URL) && !text.includes('star_notice'), text);
});

// The real commands, in a process that believes it is on a terminal, with a
// home of its own and none of the variables that mark a test, a build job or
// an AI session.
function runCli(home, args, { terminal = true } = {}) {
  const preload = path.join(home, 'terminal.js');
  fs.writeFileSync(preload, 'process.stdout.isTTY = true;\n');
  const env = { HOME: home, USERPROFILE: home, TERM: 'dumb', NO_COLOR: '1' };
  for (const name of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[name]) env[name] = process.env[name];
  }
  const run = spawnSync(process.execPath, [...(terminal ? ['--require', preload] : []), CLI, ...args], { cwd: home, env, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr || run.stdout);
  return run.stdout;
}

test('init, install and update end with the invitation once per person', (t) => {
  const home = tempDir(t);
  const project = path.join(home, 'project');

  const piped = runCli(home, ['init', project, '--no-interactive', '--no-hooks'], { terminal: false });
  assert.ok(!piped.includes(REPOSITORY_URL), 'an app reading the output gets no invitation');

  const updated = runCli(home, ['update', project, '--no-hooks']);
  assert.ok(updated.trimEnd().endsWith(REPOSITORY_URL), updated.slice(-600));
  assert.ok(!runCli(home, ['update', project, '--no-hooks']).includes(REPOSITORY_URL));

  for (const command of [['init', path.join(home, 'new')], ['install', project]]) {
    fs.rmSync(statePath(home));
    const output = runCli(home, [...command, '--no-interactive', '--no-hooks']);
    assert.ok(output.trimEnd().endsWith(REPOSITORY_URL), `${command[0]}: ${output.slice(-600)}`);
  }
});

test('setup ends with the invitation too', (t) => {
  const home = tempDir(t);
  const project = path.join(home, 'project');
  runCli(home, ['install', project, '--no-interactive', '--no-hooks'], { terminal: false });
  const output = runCli(home, ['setup', project, '--defaults']);
  assert.ok(output.trimEnd().endsWith(REPOSITORY_URL), output.slice(-600));
});
