'use strict';

// Every copy of the project aioson opens is written down until its folder is
// gone, closed by itself when nothing uses it, and what it held is kept. A
// worktree made by hand is only its owner's to remove.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { runWorktreeCopies } = require('../src/commands/worktree-copies');
const { runStorageTriage } = require('../src/commands/storage-triage');
const { runFeatureTriage } = require('../src/commands/feature-triage');
const { runFeatureClose } = require('../src/commands/feature-close');
const { buildRecapResponse } = require('../src/commands/hooks-recap');
const copies = require('../src/lib/lane-copies');
const { recordedCopies, sweepCopies, finishedCopies, handmadeWorktrees } = require('../src/lib/project-copies');

const logger = { log() {}, error() {}, warn() {} };
const DAY = 24 * 60 * 60 * 1000;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

function project(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-copies-')));
  const write = (relative, text) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), text);
  };
  t.after(() => {
    for (const record of recordedCopies(root)) for (const item of record.copies) copies.closeCopy(record.top, item);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  write('.gitignore', 'node_modules/\n.env\n.aioson/runtime/\n');
  write('src/a.js', 'first\n');
  write('package.json', '{}\n');
  write('node_modules/dep/index.js', 'module.exports = 1;\n');
  write('.aioson/context/features.md', '# Features\n\n| slug | status | started | completed |\n|---|---|---|---|\n| demo | in_progress | 2026-12-01 | — |\n');
  git(root, 'init', '-q');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'base');
  write('src/a.js', 'second\n');
  git(root, 'commit', '-qam', 'second');
  const run = options => runWorktreeCopies({ args: [root], options: { json: true, ...options }, logger });
  return { root, write, run, dependency: () => fs.existsSync(path.join(root, 'node_modules/dep/index.js')) };
}

const read = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

test('a copy for a check opens the version asked, with the dependencies linked, and goes whole when closed', async t => {
  const { root, run, write, dependency } = project(t);
  assert.equal((await run({ open: true })).reason, 'missing_reason');
  assert.equal((await run({ open: true, for: 'x', at: 'no-such-commit' })).reason, 'unknown_version');
  write('src/a.js', 'not committed\n');
  const before = await run({ open: true, for: 'compare with the version before', at: 'HEAD~1' });
  const now = await run({ open: true, for: 'the code as it is' });
  assert.equal(read(path.join(before.dir, 'src/a.js')), 'first\n');
  assert.equal(read(path.join(now.dir, 'src/a.js')), 'not committed\n');
  assert.equal(read(path.join(before.dir, 'node_modules/dep/index.js')), 'module.exports = 1;\n');
  const listed = await run({});
  assert.deepEqual(listed.copies.map(item => [item.kind, item.why, item.finished]), [['check', 'compare with the version before', null], ['check', 'the code as it is', null]]);
  assert.deepEqual(listed.handmade, [], 'what aioson opened is not taken for a hand-made one');
  for (const { id, dir } of [before, now]) {
    const closed = await run({ close: id });
    assert.equal(closed.ok, true, closed.message);
    assert.deepEqual(closed.patches, []);
    assert.equal(fs.existsSync(path.dirname(dir)), false, 'nor the folder that held it');
  }
  assert.deepEqual(recordedCopies(root), []);
  assert.equal(git(root, 'worktree', 'list').trim().split('\n').length, 1);
  assert.equal(dependency(), true);
  assert.equal((await run({ close: before.id })).reason, 'unknown_copy');
});

test('a check left from yesterday is closed by the cleanup, and what it had changed is kept', async t => {
  const { root, run, dependency } = project(t);
  const { dir } = await run({ open: true, for: 'a check', at: 'HEAD' });
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'tried here\n');
  assert.deepEqual((await run({ clean: true })).cleaned, [], 'a check of today stays');
  const [swept] = sweepCopies(root, { now: Date.now() + 2 * DAY });
  assert.match(swept.reason, /more than a day ago/);
  assert.match(read(path.join(root, swept.patches[0])), /\+tried here/);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(dependency(), true);
});

test('closing or abandoning a feature closes its copies, and only its own', async t => {
  const { root, run, write } = project(t);
  const mine = await run({ open: true, for: 'a check', feature: 'demo' });
  const other = await run({ open: true, for: 'another check', feature: 'other' });
  const closed = await runFeatureClose({ args: [root], options: { feature: 'demo', verdict: 'PASS', json: true, force: true }, logger });
  assert.equal(closed.ok, true, JSON.stringify(closed.blockers));
  assert.ok(closed.updates.some(line => /copies of the project: 1 closed \(demo is closed\)/.test(line)), closed.updates.join('\n'));
  assert.deepEqual([mine, other].map(item => fs.existsSync(item.dir)), [false, true]);
  write('.aioson/context/features.md', '# Features\n\n| slug | status | started | completed |\n|---|---|---|---|\n| other | in_progress | 2026-12-01 | — |\n');
  const abandoned = await runFeatureTriage({ args: [root], options: { abandon: 'other', json: true, 'include-active': true }, logger });
  assert.equal(fs.existsSync(other.dir), false, JSON.stringify(abandoned));
});

test('a folder a process holds stays written down until a later cleanup removes it', async t => {
  const { root, run } = project(t);
  const { id, dir } = await run({ open: true, for: 'a check' });
  const held = t.mock.method(copies, 'closeCopy', () => false);
  const first = await run({ close: id });
  assert.equal(first.ok, false);
  assert.match(first.message, /A process still holds .*the next cleanup tries again/);
  held.mock.restore();
  assert.deepEqual(finishedCopies(root).map(item => item.reason), ['a process held it when it was closed']);
  assert.equal((await run({ clean: true })).cleaned[0].closed, 1);
  assert.equal(fs.existsSync(dir), false);
});

test('a copy that lost its link to the repository is never emptied before somebody reads it', async t => {
  const { root, run } = project(t);
  const { dir } = await run({ open: true, for: 'a check' });
  const link = path.join(dir, '.git');
  const saved = fs.readFileSync(link, 'utf8');
  fs.rmSync(link);
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'work nobody saved\n');
  const [result] = sweepCopies(root, { now: Date.now() + 2 * DAY });
  assert.deepEqual([result.closed, result.unread.length], [0, 1]);
  assert.equal(read(path.join(dir, 'src/a.js')), 'work nobody saved\n');
  fs.writeFileSync(link, saved);
  assert.equal(sweepCopies(root, { now: Date.now() + 2 * DAY })[0].closed, 1);
});

test('a session that starts closes, beside itself, the copies a dead one left', async t => {
  const { root, run } = project(t);
  const { id, dir } = await run({ open: true, for: 'a check' });
  const file = path.join(root, '.aioson/runtime/copies', `${id}.json`);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...record, opened_at: new Date(Date.now() - 2 * DAY).toISOString() }));
  await buildRecapResponse(root, { source: 'startup' }, { source: 'claude', env: { ...process.env } });
  const until = Date.now() + 60000;
  while (fs.existsSync(file) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual([fs.existsSync(file), fs.existsSync(dir)], [false, false]);
});

// The git folder of a worktree, made to look unused for `days`.
function age(place, days) {
  const admin = path.resolve(place, fs.readFileSync(path.join(place, '.git'), 'utf8').replace('gitdir: ', '').trim());
  const at = new Date(Date.now() - days * DAY);
  for (const name of ['HEAD', 'index', 'logs/HEAD']) if (fs.existsSync(path.join(admin, name))) fs.utimesSync(path.join(admin, name), at, at);
}

test('a worktree made by hand and left is offered to its owner, and its work and the dependencies survive it', async t => {
  const { root, run, dependency } = project(t);
  const beside = name => { const place = `${root}-${name}`; t.after(() => fs.rmSync(place, { recursive: true, force: true })); return place; };
  const [left, fresh, own, lost] = ['left', 'fresh', 'own', 'lost'].map(beside);
  for (const place of [left, fresh, lost]) git(root, 'worktree', 'add', '-q', '--detach', place, 'HEAD~1');
  git(root, 'worktree', 'add', '-q', '-b', 'work/own', own);
  for (const place of [own, lost]) {
    fs.writeFileSync(path.join(place, 'src/own.js'), 'own work\n');
    git(place, 'add', '-A');
    git(place, 'commit', '-qm', 'own work');
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(left, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(left, 'src/a.js'), 'probe\n');
  for (const place of [left, own, lost]) age(place, 10);
  const named = items => items.map(item => path.basename(item.path).replace(`${path.basename(root)}-`, '')).sort();
  const all = (await run({})).handmade;
  assert.deepEqual(named(all), ['fresh', 'left', 'lost', 'own']);
  // `changed` is measured with git status, which may touch the index: the age is read before it.
  for (const place of [left, own, lost]) age(place, 10);
  assert.deepEqual(named(handmadeWorktrees(root).filter(item => item.leftover)), ['left'], 'one in use, or with commits of its own, is somebody\'s work');

  for (const place of [left, own, lost]) age(place, 10);
  const report = await runStorageTriage({ args: [root], options: { json: true }, logger });
  const [offer] = report.findings.filter(item => item.kind === 'handmade_worktree');
  assert.equal(offer.decides, 'owner');
  assert.match(offer.reason, /made by hand, idle for 10 days; the project already has its commit, and its \d+ changed file\(s\) are kept as a patch/);
  for (const place of [left]) age(place, 10);
  const removed = await runStorageTriage({ args: [root], options: { json: true, remove: offer.path }, logger });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.match(read(path.join(root, removed.steps[0].patch)), /\+probe/);
  assert.equal(fs.existsSync(left), false);
  assert.equal(dependency(), true, 'the link to the dependencies goes first');
  assert.deepEqual([fresh, own, lost].map(place => fs.existsSync(place)), [true, true, true]);
});
