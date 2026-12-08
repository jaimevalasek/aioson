'use strict';

// Windows PowerShell 5 and Notepad save UTF-8 with a byte-order mark, which
// JSON.parse refuses. A BOM is formatting, not corruption: the hand-written
// parts of install.json and settings.local.json must survive an update, and
// a config that cannot be backed up must not be replaced.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { installTemplate } = require('../src/installer');
const { mergeConfigFile } = require('../src/installer-config-merge');

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'aioson-install-bom-'));
}

test('install.json saved with a BOM keeps its backup provider and install profile across an update', async () => {
  const dir = await makeTempDir();
  await installTemplate(dir, { mode: 'install' });
  const metaPath = path.join(dir, '.aioson', 'install.json');
  const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  meta.backup = { provider: 'local', path: 'D:/backups' };
  await fs.writeFile(metaPath, `\uFEFF${JSON.stringify(meta, null, 2)}\n`, 'utf8');

  await installTemplate(dir, { mode: 'update' });
  const after = JSON.parse((await fs.readFile(metaPath, 'utf8')).replace(/^\uFEFF/, ''));
  assert.deepEqual(after.backup, { provider: 'local', path: 'D:/backups' });
  assert.deepEqual(after.install_profile, meta.install_profile);
  await assert.rejects(fs.access(`${metaPath}.corrupt`), 'a BOM is not corruption: nothing is set aside');
});

test('a corrupted install.json is set aside before the rewrite', async () => {
  const dir = await makeTempDir();
  await installTemplate(dir, { mode: 'install' });
  const metaPath = path.join(dir, '.aioson', 'install.json');
  const broken = '{ "backup": { "provider": "local", }, }\n';
  await fs.writeFile(metaPath, broken, 'utf8');

  await installTemplate(dir, { mode: 'update' });
  assert.equal(await fs.readFile(`${metaPath}.corrupt`, 'utf8'), broken);
  assert.equal(JSON.parse(await fs.readFile(metaPath, 'utf8')).managed_by, 'aioson');
});

test('settings.local.json saved with a BOM keeps the operator env and own allow rules', async () => {
  const dir = await makeTempDir();
  const settingsPath = path.join(dir, '.claude', 'settings.local.json');
  await fs.mkdir(path.dirname(settingsPath), { recursive: true });
  const own = { env: { MY_FLAG: '1' }, permissions: { allow: ['Bash(make deploy:*)'] } };
  await fs.writeFile(settingsPath, `\uFEFF${JSON.stringify(own, null, 2)}\n`, 'utf8');

  await installTemplate(dir, { mode: 'install', tool: 'claude' });
  const after = JSON.parse((await fs.readFile(settingsPath, 'utf8')).replace(/^\uFEFF/, ''));
  assert.deepEqual(after.env, { MY_FLAG: '1' });
  assert.ok(after.permissions.allow.includes('Bash(make deploy:*)'));
  assert.notEqual(after.permissions.allow.length, 1, 'the generator merged its own rules: the file was rewritten, not skipped');
});

test('an unparseable config whose backup fails is left untouched, not replaced by the template', async (t) => {
  const dir = await makeTempDir();
  const rel = path.join('.aioson', 'config', 'sample.json');
  const templatePath = path.join(dir, 'template-sample.json');
  await fs.writeFile(templatePath, '{ "a": 1 }\n', 'utf8');
  await fs.mkdir(path.join(dir, '.aioson', 'config'), { recursive: true });
  const userBytes = '{ "a": 2, broken';
  await fs.writeFile(path.join(dir, rel), userBytes, 'utf8');

  // The backup destination is a FILE where a folder must go, so the copy fails.
  const blocked = path.join(dir, 'blocked-backup-root');
  await fs.writeFile(blocked, 'not a folder', 'utf8');

  const result = await mergeConfigFile({ templatePath, targetDir: dir, relPath: rel, backupRoot: blocked });
  assert.equal(result.action, 'invalid_kept');
  assert.ok(result.backupError);
  assert.equal(await fs.readFile(path.join(dir, rel), 'utf8'), userBytes);
});
