'use strict';

// "Files updated" counts the files an update actually changes. It used to
// count every template file it walked, so a no-op update reported ~485
// updates; and a dry run with --lang counted a backup the copy step and the
// language step would each take of the same edited prompt, where the real
// run takes one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { installTemplate } = require('../src/installer');
const { createTranslator } = require('../src/i18n');
const { runUpdate } = require('../src/commands/update');

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-update-count-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function update(dir, options) {
  const lines = [];
  const { t } = createTranslator('en');
  const logger = { log: (line) => lines.push(String(line)), error() {} };
  const result = await runUpdate({ args: [dir], options: { 'no-hooks': true, ...options }, logger, t });
  const count = (label) => {
    const line = lines.find((entry) => entry.startsWith(`${label}: `));
    return line ? Number(line.slice(label.length + 2)) : null;
  };
  return { result, updated: count('Files updated'), backups: count('Backups created') };
}

const CONTEXT = `---
project_name: "demo"
project_type: "web_app"
profile: "developer"
framework: "Node"
framework_installed: true
classification: "MICRO"
interaction_language: "en"
conversation_language: "en"
---

# Project Context
`;

test('an update over a project already holding this template updates nothing', async (t) => {
  const dir = await tmp(t);
  await installTemplate(dir, { mode: 'install' });

  const { result, updated, backups } = await update(dir, {});

  assert.deepEqual(result.copied, [], 'no file changed, so none is reported as updated');
  assert.equal(updated, 0);
  assert.equal(backups, 0);
  assert.ok(result.skipped.some((entry) => entry.path === '.aioson/agents/dev.md' && entry.reason === 'unchanged'));
});

test('update counts the files whose bytes it changed or created, and nothing else', async (t) => {
  const dir = await tmp(t);
  await installTemplate(dir, { mode: 'install' });
  await fs.appendFile(path.join(dir, '.aioson/agents/dev.md'), '\nlocal edit\n', 'utf8');
  await fs.unlink(path.join(dir, '.aioson/agents/qa.md'));

  const { result, updated, backups } = await update(dir, {});

  assert.deepEqual([...result.copied].sort(), ['.aioson/agents/dev.md', '.aioson/agents/qa.md']);
  assert.equal(updated, 2);
  assert.equal(backups, 1, 'only the edited file had something to back up');
});

test('install --force over an identical project rewrites nothing', async (t) => {
  const dir = await tmp(t);
  await installTemplate(dir, { mode: 'install' });

  const result = await installTemplate(dir, { mode: 'install', overwrite: true });

  assert.deepEqual(result.copied, []);
  assert.deepEqual(result.backedUp, []);
});

test('update --dry-run reports the very counts the real run then produces, backups included', async (t) => {
  const dir = await tmp(t);
  await installTemplate(dir, { mode: 'install' });
  await fs.writeFile(path.join(dir, '.aioson/context/project.context.md'), CONTEXT, 'utf8');
  await fs.appendFile(path.join(dir, '.aioson/agents/dev.md'), '\nlocal edit\n', 'utf8');

  const preview = await update(dir, { 'dry-run': true, lang: 'pt-BR' });
  const real = await update(dir, { lang: 'pt-BR' });

  assert.deepEqual(preview.result.copied, real.result.copied);
  assert.equal(preview.updated, real.updated);
  assert.equal(real.backups, 1, 'the real run backs the edited prompt up once');
  assert.equal(preview.backups, real.backups, 'the preview counts the backups the real run makes');
});
