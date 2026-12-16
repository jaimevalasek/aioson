'use strict';

// The update's git footprint and its permissions notices, after a review
// re-ran them against real projects:
//   - `update --dry-run` predicted only the template copy: the permissions
//     outputs, the ignore files and install.json — written after the copy —
//     were called untouched while the real run rewrote them;
//   - a project reached through a junction/symlink got an empty prediction;
//   - a repository with no commit yet got no footprint at all;
//   - a tracked install.json was warned about on every update;
//   - a regenerated file equal to the pending one was warned as rewritten;
//   - local settings that did not parse were replaced in silence.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { installTemplate } = require('../src/installer');
const { createTranslator } = require('../src/i18n');
const { runUpdate } = require('../src/commands/update');
const { logPermissionNotices } = require('../src/commands/install');
const { generatePermissions } = require('../src/permissions-generator');
const { previewUpdateFootprint, plannedUpdatePaths, snapshotUpdateTree } = require('../src/lib/update-git-footprint');

const DEV_PROMPT = '.aioson/agents/dev.md';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function gitInit(dir) {
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
}

async function installedRepo(t, prefix = 'aioson-update-review-') {
  const dir = tempDir(t, prefix);
  gitInit(dir);
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  await installTemplate(dir, { mode: 'install' });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'install');
  return dir;
}

// 'no-hooks': the default hooks install writes machine-global AI tool settings.
async function update(dir, options = {}) {
  const lines = [];
  const { t } = createTranslator('en');
  const result = await runUpdate({ args: [dir], options: { 'no-hooks': true, ...options }, logger: { log: (line) => lines.push(String(line)), error() {} }, t });
  return { result, lines };
}

function editJson(file, patch) {
  fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...patch }, null, 2)}\n`);
}

test('a dry run predicts the pending files the steps after the copy rewrite, exactly as the real run rewrites them', async (t) => {
  const dir = await installedRepo(t);
  editJson(path.join(dir, '.codex', 'permissions.json'), { my_note: 'pending' });
  fs.appendFileSync(path.join(dir, '.opencode', 'permissions.yaml'), '# my pending comment\n');
  // A policy line an earlier release appended to the project's own .gitignore.
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n.aioson/runtime/\nmy-rule/\n');
  const nested = path.join(dir, '.aioson', '.gitignore');
  const kept = fs.readFileSync(nested, 'utf8').split('\n').filter((line) => !line.includes('install.json')).join('\n');
  fs.writeFileSync(nested, `${kept}\nmy-local-ignore/\n`);
  const expected = ['.aioson/.gitignore', '.codex/permissions.json', '.gitignore', '.opencode/permissions.yaml'];

  const dry = (await update(dir, { 'dry-run': true })).result.gitFootprint;
  assert.deepEqual(dry.rewrittenPending, expected);
  assert.equal(dry.untouchedPending, 0);
  const { result, lines } = await update(dir);
  assert.deepEqual(result.gitFootprint.rewrittenPending, expected);
  assert.deepEqual(result.gitFootprint.rewrittenPending, dry.rewrittenPending);
  // install.json is no longer ignored here: framework bookkeeping, in both modes, never a warning line.
  assert.deepEqual(dry.bookkeeping, ['.aioson/install.json']);
  assert.deepEqual(result.gitFootprint.bookkeeping, ['.aioson/install.json']);
  assert.ok(!lines.includes('    - .aioson/install.json'), lines.join('\n'));
});

test('when the copy would rewrite the protocol, the dry run lists every permissions output', async (t) => {
  const dir = await installedRepo(t);
  // A key the template ships and the project lacks: the update merges it back.
  const protocol = path.join(dir, '.aioson', 'config', 'autonomy-protocol.json');
  const data = JSON.parse(fs.readFileSync(protocol, 'utf8'));
  delete data.agents;
  fs.writeFileSync(protocol, `${JSON.stringify(data, null, 2)}\n`);
  const preview = await installTemplate(dir, { mode: 'update', overwrite: true, dryRun: true });
  assert.ok(preview.copied.includes('.aioson/config/autonomy-protocol.json'), preview.copied.join('\n'));
  for (const output of ['.claude/settings.local.json', '.codex/permissions.json', '.opencode/permissions.yaml']) {
    assert.ok(preview.plannedFinish.includes(output), `${output} missing from ${preview.plannedFinish.join(', ')}`);
  }
  assert.ok(preview.plannedFinish.includes('.aioson/install.json'));
  assert.equal(JSON.parse(fs.readFileSync(protocol, 'utf8')).agents, undefined, 'a dry run writes nothing');
});

test('a project reached through a junction or symlink still gets its prediction', (t) => {
  const real = tempDir(t, 'aioson-update-junction-real-');
  const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-update-junction-link-')), 'project');
  t.after(() => fs.rmSync(path.dirname(link), { recursive: true, force: true }));
  try {
    fs.symlinkSync(real, link, 'junction');
  } catch (error) {
    t.skip(`cannot create a directory link here: ${error.code}`);
    return;
  }
  // git names the real root, with forward slashes, whatever path the project was reached by.
  const before = { head: 'h', repoRoot: fs.realpathSync.native(real).replace(/\\/g, '/'), paths: new Map([[DEV_PROMPT, '1:1'], ['notes.txt', '2:2']]) };
  assert.deepEqual(previewUpdateFootprint(before, link, [DEV_PROMPT]), { dryRun: true, changed: null, rewrittenPending: [DEV_PROMPT], untouchedPending: 1 });
});

test('a repository with no commit yet still gets a footprint, in both modes', async (t) => {
  const dir = tempDir(t, 'aioson-update-nohead-');
  gitInit(dir);
  await installTemplate(dir, { mode: 'install' });
  fs.appendFileSync(path.join(dir, DEV_PROMPT), '\nmy edit, nothing committed yet\n');
  const snapshot = snapshotUpdateTree(dir);
  assert.ok(snapshot, 'a status without HEAD is still a status');
  assert.equal(snapshot.head, null);
  const dry = (await update(dir, { 'dry-run': true })).result.gitFootprint;
  assert.ok(dry && dry.rewrittenPending.includes(DEV_PROMPT), JSON.stringify(dry));
  const real = (await update(dir)).result.gitFootprint;
  assert.ok(real && real.rewrittenPending.includes(DEV_PROMPT), JSON.stringify(real));
  assert.deepEqual(real.rewrittenPending, dry.rewrittenPending);
});

test('a tracked install.json is bookkeeping on every update, never a rewritten-pending warning', async (t) => {
  const dir = await installedRepo(t);
  git(dir, 'add', '-f', '.aioson/install.json');
  git(dir, 'commit', '-qm', 'legacy: install.json tracked');
  await update(dir); // left uncommitted: install.json is pending from now on
  const dry = (await update(dir, { 'dry-run': true })).result.gitFootprint;
  const { result, lines } = await update(dir);
  for (const footprint of [dry, result.gitFootprint]) {
    assert.deepEqual(footprint.rewrittenPending, []);
    assert.deepEqual(footprint.bookkeeping, ['.aioson/install.json']);
  }
  assert.ok(!lines.some((line) => line.startsWith('Warning:')), lines.join('\n'));
  // Where it is still named: the tracked-but-ignored notice, with its remedy.
  assert.ok(result.trackedIgnored.includes('.aioson/install.json'));
});

test('a pending output regenerated with the same bytes is not reported as rewritten', async (t) => {
  const dir = await installedRepo(t);
  const output = path.join(dir, '.codex', 'permissions.json');
  // HEAD holds an older output; the disk holds the generated one (pending).
  editJson(output, { legacy_note: 'older output' });
  git(dir, 'commit', '-qam', 'older output');
  await generatePermissions(dir);
  // A protocol newer than the output: the update rewrites it as is ('stale').
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(dir, '.aioson', 'config', 'autonomy-protocol.json'), later, later);
  const bytes = fs.readFileSync(output);
  const mtimeBefore = fs.statSync(output).mtimeMs;
  const { result } = await update(dir);
  assert.ok(bytes.equals(fs.readFileSync(output)), 'same bytes');
  assert.notEqual(fs.statSync(output).mtimeMs, mtimeBefore, 'the update did rewrite it');
  assert.deepEqual(result.gitFootprint.rewrittenPending, []);
  assert.equal(result.gitFootprint.untouchedPending, 1);
});

test('the dry run plans the profile rename the real run makes', (t) => {
  const dir = tempDir(t, 'aioson-update-profile-');
  const context = path.join(dir, '.aioson', 'context', 'project.context.md');
  fs.mkdirSync(path.dirname(context), { recursive: true });
  fs.writeFileSync(context, '---\nproject_name: "demo"\nprofile: beginner\n---\n# Context\n');
  assert.ok(plannedUpdatePaths({ copied: [] }, null, dir).includes('.aioson/context/project.context.md'));
  fs.writeFileSync(context, '---\nproject_name: "demo"\nprofile: creator\n---\n# Context\nprofile: beginner\n');
  assert.ok(!plannedUpdatePaths({ copied: [] }, null, dir).includes('.aioson/context/project.context.md'));
});

test('local settings that did not parse are named in the human output, with the backup that holds them', async (t) => {
  const dir = await installedRepo(t);
  const settings = path.join(dir, '.claude', 'settings.local.json');
  const mine = '{\n  // my notes\n  "env": { "MY_TOKEN_NAME": "x" }\n}\n';
  fs.writeFileSync(settings, mine);
  const { result, lines } = await update(dir);
  const notice = result.permissions.notices.find((entry) => entry.kind === 'unparseable_claude_settings');
  assert.ok(notice && notice.backup, JSON.stringify(result.permissions.notices));
  assert.equal(fs.readFileSync(path.join(dir, notice.backup), 'utf8'), mine);
  const line = lines.find((entry) => entry.startsWith('Warning: .claude/settings.local.json was not valid JSON'));
  assert.ok(line, lines.join('\n'));
  assert.ok(line.includes(notice.backup), line);
});

test('the human notices are the ones that report something done to the person\'s files', () => {
  // Each line comes from the locale (key and params), in real or dry wording.
  const t = (key, params) => `${key} ${JSON.stringify(params)}`;
  const permissions = {
    notices: [
      { kind: 'unexpected_claude_allow', message: 'preserved operator allow rule' },
      { kind: 'retired_claude_deny', path: '.claude/settings.local.json', entries: ['Bash(*>*)'], message: 'broken deny rules removed' },
      { kind: 'legacy_claude_settings_retired', path: '.claude/settings.json', target: '.claude/settings.local.json', removed: 3, deleted: true, message: 'moved' }
    ]
  };
  const lines = [];
  logPermissionNotices({ log: (line) => lines.push(line) }, permissions, t);
  assert.deepEqual(lines, [
    '',
    'permissions_notice.retired_deny {"path":".claude/settings.local.json","count":1}',
    'permissions_notice.legacy_retired_deleted {"path":".claude/settings.json","target":".claude/settings.local.json","count":3}'
  ]);
  const dry = [];
  logPermissionNotices({ log: (line) => dry.push(line) }, permissions, t, { dryRun: true });
  assert.deepEqual(dry.slice(1).map((line) => line.split(' ')[0]), ['permissions_notice.retired_deny_dry_run', 'permissions_notice.legacy_retired_deleted_dry_run']);
  const none = [];
  logPermissionNotices({ log: (line) => none.push(line) }, null, t);
  logPermissionNotices({ log: (line) => none.push(line) }, { error: 'boom' }, t);
  assert.deepEqual(none, []);
});
