'use strict';

// A second QA pass over the update's prediction and its permissions notices,
// run against real projects:
//   - `update --dry-run` called a pending `.agents/hooks.json` untouched while
//     the real update's hooks step scrubbed old AIOSON lines out of it;
//   - the dry run said nothing about local settings the real run replaces;
//   - the warning was English-only and the "Backups created" line above it
//     said 0 while the warning named the backup;
//   - the finishing steps (git-guard baseline, root seeds, the legacy shared
//     settings, `.gitkeep`) and the install/init notice were unpinned.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { installTemplate } = require('../src/installer');
const { createTranslator } = require('../src/i18n');
const { runUpdate } = require('../src/commands/update');
const { runInstall } = require('../src/commands/install');

const DEV_PROMPT = '.aioson/agents/dev.md';
const LOCAL_SETTINGS = '.claude/settings.local.json';
const BROKEN_SETTINGS = '{ "env": { "MY_ENV": "keep-me" }, "permissions": { "allow": ["Bash(my-tool:*)"] },, }\n';

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

async function installedRepo(t, prefix = 'aioson-update-qa2-') {
  const dir = tempDir(t, prefix);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  await installTemplate(dir, { mode: 'install' });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'install');
  return dir;
}

// A temporary home with every harness override cleared: the hooks step writes
// machine-wide settings, and here it writes them nowhere real.
async function withTempHome(t, fn) {
  const home = tempDir(t, 'aioson-update-qa2-home-');
  const keys = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  for (const key of keys.slice(4)) delete process.env[key];
  try {
    return await fn(home);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// `t`: the English translator, or a stub that prints the key and its params.
const keyedT = (key, params) => `${key} ${JSON.stringify(params || {})}`;

async function update(dir, options = {}, t = createTranslator('en').t) {
  const lines = [];
  const result = await runUpdate({ args: [dir], options, logger: { log: (line) => lines.push(String(line)), error() {} }, t });
  return { result, lines };
}

test('update --dry-run with the hooks step predicts the pending project hooks file the real update rewrites', async (t) => {
  const dir = await installedRepo(t);
  await withTempHome(t, async (home) => {
    // agy is installed on this machine: its folder is what detection looks for.
    fs.mkdirSync(path.join(home, '.gemini', 'antigravity'), { recursive: true });
    const file = path.join(dir, '.agents', 'hooks.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const pending = `${JSON.stringify({
      hooks: {
        PostToolUse: [
          { matcher: '*', hooks: [{ type: 'command', command: 'aioson hooks:emit . --agent=dev --source=antigravity' }] },
          { matcher: '*', hooks: [{ type: 'command', command: 'echo my-own-hook' }] }
        ]
      }
    }, null, 2)}\n`;
    fs.writeFileSync(file, pending);

    const dry = (await update(dir, { 'dry-run': true })).result;
    assert.equal(fs.readFileSync(file, 'utf8'), pending, 'a dry run writes nothing');
    assert.ok(dry.hooksInstall && Array.isArray(dry.hooksInstall.results), JSON.stringify(dry.hooksInstall));
    assert.ok(dry.gitFootprint.rewrittenPending.includes('.agents/hooks.json'), JSON.stringify(dry.gitFootprint));

    const real = (await update(dir)).result;
    assert.notEqual(fs.readFileSync(file, 'utf8'), pending, 'the real update scrubbed the old line');
    assert.match(fs.readFileSync(file, 'utf8'), /my-own-hook/);
    assert.deepEqual(real.gitFootprint.rewrittenPending, dry.gitFootprint.rewrittenPending);
  });
});

test('the dry run prints the notice about unparseable local settings in dry wording, and writes nothing', async (t) => {
  const dir = await installedRepo(t);
  const settings = path.join(dir, LOCAL_SETTINGS);
  fs.writeFileSync(settings, BROKEN_SETTINGS);

  const keyed = await update(dir, { 'dry-run': true, 'no-hooks': true }, keyedT);
  assert.ok(keyed.lines.includes(`permissions_notice.unparseable_dry_run {"path":"${LOCAL_SETTINGS}"}`), keyed.lines.join('\n'));
  assert.equal(fs.readFileSync(settings, 'utf8'), BROKEN_SETTINGS);

  const english = await update(dir, { 'dry-run': true, 'no-hooks': true });
  assert.ok(english.lines.includes(`Warning: ${LOCAL_SETTINGS} is not valid JSON; a real run rewrites it with AIOSON's rules only and keeps the previous file — with any env, hooks or rules of yours — in a backup.`), english.lines.join('\n'));
});

test('the real run counts the settings backup it names, and says it in the project language', async (t) => {
  const dir = await installedRepo(t);
  fs.writeFileSync(path.join(dir, LOCAL_SETTINGS), BROKEN_SETTINGS);

  const { result, lines } = await update(dir, { 'no-hooks': true }, keyedT);
  const notice = result.permissions.notices.find((entry) => entry.kind === 'unparseable_claude_settings');
  assert.ok(notice && notice.backup, JSON.stringify(result.permissions.notices));
  assert.equal(fs.readFileSync(path.join(dir, notice.backup), 'utf8'), BROKEN_SETTINGS);
  const backupsLine = lines.find((line) => line.startsWith('update.backups_created'));
  assert.ok(JSON.parse(backupsLine.slice('update.backups_created '.length)).count >= 1, backupsLine);
  assert.ok(lines.includes(`permissions_notice.unparseable ${JSON.stringify({ path: LOCAL_SETTINGS, backup: notice.backup })}`), lines.join('\n'));

  fs.writeFileSync(path.join(dir, LOCAL_SETTINGS), BROKEN_SETTINGS);
  const pt = await update(dir, { 'no-hooks': true }, createTranslator('pt-BR').t);
  assert.ok(pt.lines.some((line) => line.startsWith(`Aviso: ${LOCAL_SETTINGS} não era um JSON válido`)), pt.lines.join('\n'));
  assert.ok(!pt.lines.includes('Backups criados: 0'), pt.lines.join('\n'));
});

test('install over a project with unparseable local settings prints the notice and counts its backup', async (t) => {
  const dir = await installedRepo(t);
  fs.writeFileSync(path.join(dir, LOCAL_SETTINGS), BROKEN_SETTINGS);
  const lines = [];
  const result = await runInstall({ args: [dir], options: { 'no-interactive': true, 'no-hooks': true }, logger: { log: (line) => lines.push(String(line)), error() {} }, t: keyedT });
  const notice = result.permissions.notices.find((entry) => entry.kind === 'unparseable_claude_settings');
  assert.ok(notice && notice.backup, JSON.stringify(result.permissions.notices));
  assert.ok(lines.includes(`permissions_notice.unparseable ${JSON.stringify({ path: LOCAL_SETTINGS, backup: notice.backup })}`), lines.join('\n'));
  const backupsLine = lines.find((line) => line.startsWith('update.backups_created'));
  assert.ok(backupsLine && JSON.parse(backupsLine.slice('update.backups_created '.length)).count >= 1, lines.join('\n'));
});

test('the finishing steps the dry run plans are the ones the real run performs', async (t) => {
  const dir = await installedRepo(t);
  // git-guard baseline: the person emptied blockPaths; the run adds the baseline back.
  const guard = path.join(dir, '.aioson', 'git-guard.json');
  fs.writeFileSync(guard, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(guard, 'utf8')), blockPaths: [] }, null, 2)}\n`);
  // A root seed an earlier release left, untouched, and an empty seed folder.
  fs.copyFileSync(path.join(__dirname, '..', 'template', 'aioson-models.json'), path.join(dir, 'aioson-models.json'));
  fs.mkdirSync(path.join(dir, 'researchs'), { recursive: true });
  // The legacy shared settings still holding the generated rules.
  const local = JSON.parse(fs.readFileSync(path.join(dir, LOCAL_SETTINGS), 'utf8'));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), `${JSON.stringify({ permissions: { allow: local.permissions.allow } }, null, 2)}\n`);
  // The context folder lost its .gitkeep.
  fs.rmSync(path.join(dir, '.aioson', 'context', '.gitkeep'));

  const preview = await installTemplate(dir, { mode: 'update', dryRun: true });
  for (const planned of ['.aioson/git-guard.json', 'aioson-models.json', 'researchs/', '.claude/settings.json', '.aioson/context/.gitkeep']) {
    assert.ok(preview.plannedFinish.includes(planned), `${planned} missing from ${preview.plannedFinish.join(', ')}`);
  }

  await installTemplate(dir, { mode: 'update' });
  assert.ok(JSON.parse(fs.readFileSync(guard, 'utf8')).blockPaths.length > 0, 'the baseline went back');
  assert.equal(fs.existsSync(path.join(dir, 'aioson-models.json')), false, 'the untouched seed went');
  assert.equal(fs.existsSync(path.join(dir, 'researchs')), false, 'the empty seed folder went');
  assert.equal(fs.existsSync(path.join(dir, '.claude', 'settings.json')), false, 'the legacy settings held only AIOSON rules and went');
  assert.equal(fs.existsSync(path.join(dir, '.aioson', 'context', '.gitkeep')), true);
});

test('update --dry-run reached through a junction or symlink predicts the pending prompt it rewrites', async (t) => {
  const real = await installedRepo(t, 'aioson-update-qa2-real-');
  fs.appendFileSync(path.join(real, DEV_PROMPT), '\nmy pending edit\n');
  const parent = tempDir(t, 'aioson-update-qa2-link-');
  const link = path.join(parent, 'project');
  try {
    fs.symlinkSync(real, link, 'junction');
  } catch (error) {
    t.skip(`cannot create a directory link here: ${error.code}`);
    return;
  }
  t.after(() => { try { fs.unlinkSync(link); } catch { /* gone */ } });
  const dry = (await update(link, { 'dry-run': true, 'no-hooks': true })).result.gitFootprint;
  assert.ok(dry && dry.rewrittenPending.includes(DEV_PROMPT), JSON.stringify(dry));
});
