'use strict';

// After `aioson update` a project's git status still listed every report an
// earlier agent session had left uncommitted, and the person read the whole
// list as the update overwriting files. The update now says, from two git
// status snapshots, which paths it changed, how many pending ones it left
// exactly as they were, and which pending ones it rewrote (the one case that
// can cost an uncommitted edit). A dry run predicts the last one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { installTemplate } = require('../src/installer');
const { createTranslator } = require('../src/i18n');
const { runUpdate } = require('../src/commands/update');
const { describeUpdateFootprint, previewUpdateFootprint } = require('../src/lib/update-git-footprint');

const DEV_PROMPT = '.aioson/agents/dev.md';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// An installed project committed to git, then three kinds of pending work:
// an edited project file, an untracked note, an uncommitted edit to a prompt
// the update owns.
async function committedProject(t) {
  const dir = tempDir(t, 'aioson-update-footprint-');
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  await installTemplate(dir, { mode: 'install' });
  git('add', '-A');
  git('commit', '-qm', 'install');
  fs.appendFileSync(path.join(dir, 'README.md'), 'pending line\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'untracked\n');
  fs.appendFileSync(path.join(dir, DEV_PROMPT), '\nmy uncommitted tweak\n');
  return dir;
}

// 'no-hooks': the default hooks install writes machine-global AI tool settings.
async function update(dir, options = {}) {
  const lines = [];
  const { t } = createTranslator('en');
  const result = await runUpdate({ args: [dir], options: { 'no-hooks': true, ...options }, logger: { log: (line) => lines.push(String(line)), error() {} }, t });
  return { result, lines };
}

test('a real update names the pending file it rewrote and counts the pending ones it left alone', async (t) => {
  const dir = await committedProject(t);
  const { result, lines } = await update(dir);
  const footprint = result.gitFootprint;
  assert.equal(footprint.dryRun, false);
  assert.deepEqual(footprint.rewrittenPending, [DEV_PROMPT]);
  assert.equal(footprint.untouchedPending, 2);
  assert.ok(!footprint.changed.includes('README.md'));
  assert.ok(lines.some((line) => line.startsWith('Warning: 1 file(s) that already had uncommitted changes changed while the update ran')), lines.join('\n'));
  assert.ok(lines.includes(`    - ${DEV_PROMPT}`), lines.join('\n'));
  assert.ok(lines.some((line) => line.startsWith('Git: 2 file(s) with changes already pending before the update were left exactly as they were')), lines.join('\n'));
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), '# demo\npending line\n');
});

test('a dry run predicts the pending file the update would rewrite and writes nothing', async (t) => {
  const dir = await committedProject(t);
  const before = fs.readFileSync(path.join(dir, DEV_PROMPT), 'utf8');
  const { result, lines } = await update(dir, { 'dry-run': true });
  assert.deepEqual(result.gitFootprint, { dryRun: true, changed: null, rewrittenPending: [DEV_PROMPT], untouchedPending: 2 });
  assert.ok(lines.some((line) => line.startsWith('Warning: the update would rewrite 1 file(s) that have uncommitted changes')), lines.join('\n'));
  assert.equal(fs.readFileSync(path.join(dir, DEV_PROMPT), 'utf8'), before);
});

test('preview includes a pending context only when its version will be raised', async t => {
  const dir = await committedProject(t);
  const context = '.aioson/context/project.context.md';
  const file = path.join(dir, context);
  const before = '---\naioson_version: "0.1.8"\n---\nlocal edit\n';
  fs.writeFileSync(file, before);
  const preview = async () => (await update(dir, { 'dry-run': true })).result.gitFootprint.rewrittenPending;
  const planned = await preview();
  assert.ok(planned.includes(context));
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.deepEqual((await update(dir)).result.gitFootprint.rewrittenPending, planned);
  assert.match(fs.readFileSync(file, 'utf8'), /local edit/);
  assert.ok(!(await preview()).includes(context));
});

test('an update with nothing pending reports only its own changes', async (t) => {
  const dir = await committedProject(t);
  execFileSync('git', ['stash', '-u', '-q'], { cwd: dir, stdio: 'ignore' });
  const { result, lines } = await update(dir);
  assert.deepEqual(result.gitFootprint.rewrittenPending, []);
  assert.equal(result.gitFootprint.untouchedPending, 0);
  assert.ok(!lines.some((line) => line.startsWith('Warning:')), lines.join('\n'));
  assert.ok(lines.some((line) => line.startsWith('Git: ')), lines.join('\n'));
});

test('outside a git work tree the update reports no git footprint', async (t) => {
  const dir = tempDir(t, 'aioson-update-footprint-nogit-');
  await installTemplate(dir, { mode: 'install' });
  const { result, lines } = await update(dir);
  assert.equal(result.gitFootprint, null);
  assert.ok(!lines.some((line) => line.startsWith('Git: ')), lines.join('\n'));
});

test('the footprint keeps new, rewritten, restored and untouched paths apart', () => {
  const snapshot = (entries) => ({ head: 'h', repoRoot: '/repo', paths: new Map(entries) });
  const before = snapshot([['a.md', '1:1'], ['b.md', '2:2'], ['c.md', '3:3']]);
  // b.md rewritten, c.md back to HEAD (gone from status), d.md newly dirty.
  const after = snapshot([['a.md', '1:1'], ['b.md', '9:9'], ['d.md', '4:4']]);
  assert.deepEqual(describeUpdateFootprint(before, after), {
    dryRun: false,
    changed: ['d.md'],
    rewrittenPending: ['b.md', 'c.md'],
    untouchedPending: 1
  });
  assert.equal(describeUpdateFootprint(null, after), null);
});

test('a dry run maps project-relative writes to repo paths when the project is a subfolder', () => {
  const repoRoot = path.resolve(os.tmpdir(), 'monorepo');
  const before = { head: 'h', repoRoot, paths: new Map([['apps/web/.aioson/agents/dev.md', '1:1'], ['apps/web/src/x.js', '2:2']]) };
  const footprint = previewUpdateFootprint(before, path.join(repoRoot, 'apps', 'web'), ['.aioson/agents/dev.md', '.aioson/agents/qa.md']);
  assert.deepEqual(footprint, { dryRun: true, changed: null, rewrittenPending: ['apps/web/.aioson/agents/dev.md'], untouchedPending: 1 });
});
