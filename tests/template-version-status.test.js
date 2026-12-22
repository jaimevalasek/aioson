'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  parseSemver,
  compareSemver,
  inspectTemplateVersion,
  sessionTemplateWarning
} = require('../src/template-version-status');

async function tmp() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'aioson-template-version-'));
}

async function install(root, templateVersion) {
  const file = path.join(root, '.aioson/install.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ template_version: templateVersion }), 'utf8');
}

test('template version comparison accepts semver suffixes', () => {
  assert.deepEqual(parseSemver('v1.44.0-dev.1'), [1, 44, 0]);
  assert.equal(compareSemver('1.38.0', '1.44.0'), -1);
  assert.equal(compareSemver('1.44.0', '1.44.0'), 0);
  assert.equal(compareSemver('1.45.0', '1.44.0'), 1);
  assert.equal(compareSemver('invalid', '1.44.0'), null);
});

test('outdated installed template produces an actionable routing warning', async () => {
  const root = await tmp();
  await install(root, '1.38.0');
  const status = await inspectTemplateVersion(root, { cliVersion: '1.44.0' });
  assert.equal(status.status, 'outdated');
  assert.equal(status.outdated, true);
  assert.match(status.warning, /template 1\.38\.0 is older than CLI 1\.44\.0/);
  assert.match(status.warning, /--expect-feature=<slug>/);
});

test('a template newer than the running CLI warns and names where that CLI lives', async () => {
  // Two copies of the CLI on one machine: the newer one updated the project,
  // the older one (an app's bundled copy) runs now. The path tells them apart.
  const root = await tmp();
  await install(root, '1.80.0');
  const status = await inspectTemplateVersion(root, { cliVersion: '1.77.0', cliRoot: 'C:/apps/host/bundled-cli' });
  assert.equal(status.status, 'ahead');
  assert.equal(status.outdated, false);
  assert.match(status.warning, /template 1\.80\.0 is newer than this CLI 1\.77\.0 \(C:\/apps\/host\/bundled-cli\)/);
  assert.match(status.warning, /npm install -g @jaimevalasek\/aioson@latest/);
});

test('current template and missing install metadata do not produce false warnings', async () => {
  const currentRoot = await tmp();
  await install(currentRoot, '1.44.0');
  const current = await inspectTemplateVersion(currentRoot, { cliVersion: '1.44.0' });
  assert.equal(current.status, 'current');
  assert.equal(current.warning, null);

  const missing = await inspectTemplateVersion(await tmp(), { cliVersion: '1.44.0' });
  assert.equal(missing.status, 'missing');
  assert.equal(missing.warning, null);
});

async function write(root, rel, content) {
  const file = path.join(root, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content, 'utf8');
}

test('a fresh clone has no install.json: the version the committed context records answers', async () => {
  // install.json is gitignored. A project cloned again drove a months-old set of
  // agents with today's CLI, and no command said so.
  const root = await tmp();
  await write(root, '.aioson/context/project.context.md', '---\nproject_name: "shop"\naioson_version: "1.7.3"\n---\n\n# Shop\n');
  const old = await inspectTemplateVersion(root, { cliVersion: '1.100.1' });
  assert.equal(old.status, 'outdated');
  assert.equal(old.outdated, true);
  assert.equal(old.path, '.aioson/context/project.context.md');
  assert.match(old.warning, /template 1\.7\.3 is older than CLI 1\.100\.1/);

  const same = await inspectTemplateVersion(root, { cliVersion: '1.7.3' });
  assert.equal(same.status, 'current');
  assert.equal(same.warning, null);

  // The install stamp is the closer record: it wins where both exist.
  await install(root, '1.100.1');
  assert.equal((await inspectTemplateVersion(root, { cliVersion: '1.100.1' })).status, 'current');
});

test('agents under a renamed or retired name, with no file for the one that took over, are named', async () => {
  const root = await tmp();
  await install(root, '1.58.0');
  for (const id of ['product', 'briefing-refiner', 'architect', 'pm']) await write(root, `.aioson/agents/${id}.md`, '# agent\n');
  const status = await inspectTemplateVersion(root, { cliVersion: '1.100.1' });
  assert.deepEqual(status.superseded_agents, [
    { missing: 'refiner', present: ['briefing-refiner'] },
    { missing: 'planner', present: ['architect', 'pm'] }
  ]);
  const said = sessionTemplateWarning(status);
  assert.match(said, /@briefing-refiner instead of @refiner and @architect, @pm instead of @planner/);
  assert.match(said, /aioson update \./);
  assert.ok(status.warning.includes(said), 'workflow:next and preflight print the same fact');
  assert.match(status.warning, /template 1\.58\.0 is older than CLI 1\.100\.1/);

  // With no version on record anywhere the files still prove it.
  await fs.rm(path.join(root, '.aioson/install.json'));
  const unstamped = await inspectTemplateVersion(root, { cliVersion: '1.100.1' });
  assert.equal(unstamped.status, 'missing');
  assert.equal(unstamped.warning, said);
});

test('plain version lag, an own agent and a project a newer CLI updated say nothing at a session start', async () => {
  const lag = await tmp();
  await install(lag, '1.99.0');
  await write(lag, '.aioson/agents/refiner.md', '# agent\n');
  // The owner's own agent under a retired id, beside the agent that took over.
  await write(lag, '.aioson/agents/analyst.md', '# mine\n');
  await write(lag, '.aioson/agents/product.md', '# agent\n');
  const status = await inspectTemplateVersion(lag, { cliVersion: '1.100.1' });
  assert.equal(status.status, 'outdated');
  assert.equal(status.superseded_agents, undefined);
  assert.equal(sessionTemplateWarning(status), null);

  const ahead = await tmp();
  await install(ahead, '2.0.0');
  await write(ahead, '.aioson/agents/pm.md', '# agent a later release brought back\n');
  const newer = await inspectTemplateVersion(ahead, { cliVersion: '1.100.1' });
  assert.equal(newer.superseded_agents, undefined);
  assert.equal(sessionTemplateWarning(newer), newer.warning);
  assert.match(newer.warning, /is newer than this CLI/);
});
