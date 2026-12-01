'use strict';

// op:profile counts a project as outdated by the aioson_version in its
// project.context.md and tells it to run `aioson update` — which never wrote that
// value, so the count never cleared. A real update now raises it, and only it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { installTemplate } = require('../src/installer');
const { createTranslator } = require('../src/i18n');
const { runUpdate } = require('../src/commands/update');
const { getCliVersionSync } = require('../src/version');
const { withContextVersion } = require('../src/lib/context-version-stamp');

const CONTEXT = '.aioson/context/project.context.md';

async function installedProject(t, context) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-update-stamp-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await installTemplate(dir, { mode: 'install' });
  await fs.writeFile(path.join(dir, CONTEXT), context, 'utf8');
  return dir;
}

// 'no-hooks': the default hooks install writes machine-global AI tool settings.
async function update(dir, options = {}, lines = []) {
  const { t } = createTranslator('en');
  return runUpdate({ args: [dir], options: { 'no-hooks': true, ...options }, logger: { log: (line) => lines.push(String(line)), error() {} }, t });
}

const readContext = (dir) => fs.readFile(path.join(dir, CONTEXT), 'utf8');

test('a real update raises a stale aioson_version and leaves every other byte as written', async (t) => {
  const before = '\uFEFF---\r\nproject_name: \'demo\'\r\naioson_version: \'0.1.8\'  \r\ngenerated_at: "2026-01-01"\r\n---\r\n\r\n# Project Context\r\naioson_version: 0.1.8 is what we started on.\r\n';
  const dir = await installedProject(t, before);
  const lines = [];
  const result = await update(dir, {}, lines);
  const cli = getCliVersionSync();
  assert.deepEqual(result.contextVersion, { changed: true, from: '0.1.8', to: cli, path: CONTEXT });
  assert.equal(await readContext(dir), before.replace("aioson_version: '0.1.8'", `aioson_version: '${cli}'`));
  assert.ok(lines.includes(`Recorded in project.context.md: aioson_version ${cli} (was 0.1.8)`), lines.join('\n'));
});

test('an unquoted stamp stays unquoted', async (t) => {
  const dir = await installedProject(t, '---\nproject_name: "demo"\naioson_version: 0.1.8\n---\n');
  await update(dir);
  assert.equal(await readContext(dir), `---\nproject_name: "demo"\naioson_version: ${getCliVersionSync()}\n---\n`);
});

test('a dry run leaves the stamp alone', async (t) => {
  const before = '---\naioson_version: "0.1.8"\n---\n';
  const dir = await installedProject(t, before);
  const result = await update(dir, { 'dry-run': true });
  assert.deepEqual(result.contextVersion, { changed: false });
  assert.equal(await readContext(dir), before);
});

test('an update never lowers a stamp newer than the running CLI', async (t) => {
  // install.json (older) is what the downgrade guard reads first, so the update runs.
  const before = '---\naioson_version: "999.0.0"\n---\n';
  const dir = await installedProject(t, before);
  const metaPath = path.join(dir, '.aioson/install.json');
  const meta = JSON.parse(await fs.readFile(metaPath, 'utf8'));
  await fs.writeFile(metaPath, JSON.stringify({ ...meta, template_version: '0.1.0' }), 'utf8');
  const result = await update(dir);
  assert.equal(result.ok, true);
  assert.deepEqual(result.contextVersion, { changed: false });
  assert.equal(await readContext(dir), before);
});

test('the stamp is raised by SemVer precedence, and an unreadable one is left alone', () => {
  const file = (value) => `---\naioson_version: "${value}"\n---\n`;
  // The lenient compare reads 1.81.0-beta as 1.81.0, which left the stamp behind for good.
  assert.equal(withContextVersion(file('1.81.0-beta'), '1.81.0').text, file('1.81.0'));
  assert.equal(withContextVersion(file('1.81.0'), '1.81.0-beta.2'), null);
  assert.equal(withContextVersion(file('1.81.0'), '1.81.0'), null);
  assert.equal(withContextVersion(file('v1.80.0'), '1.81.0').text, file('1.81.0'));
  assert.equal(withContextVersion(file('not-a-version'), '1.81.0'), null);
  // Only the frontmatter is the project's record; no frontmatter, no stamp.
  assert.equal(withContextVersion('# Notes\naioson_version: "0.1.0"\n', '1.81.0'), null);
});
