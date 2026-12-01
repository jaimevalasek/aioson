'use strict';

// `aioson update` takes back the files an earlier template shipped and this
// one no longer does — cypher.md and its slash command, genoma.md,
// hybrid-clone.md, root-level agent manifests, the .gemini commands, the
// per-locale agent copies — but only when the file still holds a version the
// framework shipped. An edited file, or one the project wrote at the same
// path, stays and is named.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { installTemplate } = require('../src/installer');
const { createTranslator } = require('../src/i18n');
const { runUpdate } = require('../src/commands/update');
const {
  fingerprint,
  inRetirementScope,
  migrateRetiredTemplateFiles
} = require('../src/migrations/retired-template-files');
const DATA = require('../src/migrations/retired-template-files.json');

const REPO = path.resolve(__dirname, '..');

async function tmp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-retired-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

async function write(dir, rel, body) {
  await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
  await fs.writeFile(path.join(dir, rel), body);
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

async function update(dir, options = {}) {
  const lines = [];
  const { t } = createTranslator('en');
  const logger = { log: (line) => lines.push(String(line)), error() {} };
  const result = await runUpdate({ args: [dir], options: { 'no-hooks': true, ...options }, logger, t });
  return { result, lines, output: lines.join('\n') };
}

function fullHistory() {
  try {
    return execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: REPO, encoding: 'utf8' }).trim() === 'false';
  } catch {
    return false;
  }
}

// The last version the template shipped at `rel`, read from git history.
function lastShipped(rel) {
  const gitRel = `template/${rel}`;
  const sha = execFileSync('git', ['log', '-1', '--no-renames', '--diff-filter=D', '--format=%H', 'HEAD', '--', gitRel], { cwd: REPO, encoding: 'utf8' }).trim();
  return execFileSync('git', ['show', `${sha}^:${gitRel}`], { cwd: REPO });
}

// The files the observation named, each as the template last shipped it.
const NAMED = [
  '.aioson/agents/cypher.md',
  '.claude/commands/aioson/agent/cypher.md',
  '.aioson/agents/genoma.md',
  '.aioson/agents/hybrid-clone.md',
  '.aioson/agents/dev.manifest.json',
  '.gemini/commands/aios-dev.toml',
  '.aioson/locales/pt-BR/agents/dev.md'
];

test('update removes the untouched files an earlier template shipped, each copied into the rollback folder', { skip: !fullHistory() && 'needs the full git history of template/' }, async (t) => {
  const dir = await tmp(t);
  await installTemplate(dir, { mode: 'install' });
  const shipped = new Map(NAMED.map((rel) => [rel, lastShipped(rel)]));
  for (const [rel, body] of shipped) await write(dir, rel, body);
  // A CRLF checkout of a shipped version is the same version.
  await write(dir, '.aioson/agents/cypher.md', shipped.get('.aioson/agents/cypher.md').toString('utf8').replace(/\n/g, '\r\n'));

  const { result, lines } = await update(dir);

  const cleanup = result.migrations.retiredFiles;
  assert.deepEqual([...cleanup.removed].sort(), [...NAMED].sort());
  for (const rel of NAMED) {
    assert.equal(await exists(path.join(dir, rel)), false, `${rel} goes`);
    assert.ok(lines.includes(`    - ${rel}`), `the update names ${rel}`);
  }
  const copy = cleanup.backedUp.find((rel) => rel.endsWith('/.aioson/agents/genoma.md'));
  assert.ok(copy, cleanup.backedUp.join(', '));
  assert.deepEqual(await fs.readFile(path.join(dir, copy)), shipped.get('.aioson/agents/genoma.md'));
  assert.equal(await exists(path.join(dir, '.aioson/locales')), false, 'the folders the locale copies left empty go too');
  assert.equal(await exists(path.join(dir, '.gemini')), true, 'never the harness folder itself');
  assert.ok(lines.some((line) => line.startsWith(`Backups created: ${result.backedUp.length + cleanup.backedUp.length}`)));
});

test('an edited retired file, or a project file at a retired path, stays and is named', async (t) => {
  const dir = await tmp(t);
  await installTemplate(dir, { mode: 'install' });
  await write(dir, '.aioson/agents/cypher.md', '# cypher\n\nOur own notes.\n');
  await write(dir, '.claude/commands/dev.md', 'My own /dev command.\n');
  // Untouched: the empty .gitkeep the retired `genomas/` folder shipped.
  await write(dir, '.aioson/genomas/.gitkeep', '');

  const { result, lines, output } = await update(dir);

  const cleanup = result.migrations.retiredFiles;
  assert.deepEqual(cleanup.removed, ['.aioson/genomas/.gitkeep']);
  assert.equal(await exists(path.join(dir, '.aioson/genomas')), false);
  assert.deepEqual([...cleanup.kept].sort(), ['.aioson/agents/cypher.md', '.claude/commands/dev.md']);
  assert.equal(await fs.readFile(path.join(dir, '.aioson/agents/cypher.md'), 'utf8'), '# cypher\n\nOur own notes.\n');
  assert.equal(await fs.readFile(path.join(dir, '.claude/commands/dev.md'), 'utf8'), 'My own /dev command.\n');
  assert.match(output, /Left 2 file\(s\) in place at paths an earlier AIOSON release shipped/);
  assert.ok(lines.includes('    - .claude/commands/dev.md'));
});

test('update --dry-run names the retired files and their backups and touches nothing', async (t) => {
  const dir = await tmp(t);
  await installTemplate(dir, { mode: 'install' });
  await write(dir, '.aioson/genomas/.gitkeep', '');

  const preview = await update(dir, { 'dry-run': true });

  const cleanup = preview.result.migrations.retiredFiles;
  assert.equal(cleanup.dryRun, true);
  assert.deepEqual(cleanup.removed, ['.aioson/genomas/.gitkeep']);
  assert.equal(cleanup.backedUp.length, 1);
  assert.match(preview.output, /Would remove 1 file\(s\) an earlier AIOSON release shipped/);
  assert.match(preview.output, /Backups created: 1/);
  assert.equal(await exists(path.join(dir, '.aioson/genomas/.gitkeep')), true);
  assert.equal(await exists(path.join(dir, '.aioson/backups')), false);

  const real = await update(dir);
  assert.deepEqual(real.result.migrations.retiredFiles.removed, cleanup.removed);
  assert.match(real.output, /Backups created: 1/);
});

test('project state, design presets, live template paths and paths outside .aioson/ and the harness folders are never taken', async (t) => {
  const dir = await tmp(t);
  const body = 'shipped once\n';
  const files = {};
  for (const rel of [
    '.aioson/context/design-doc.md',
    '.aioson/genomes/copywriting.md',
    '.aioson/skills/design/clean-saas-ui/SKILL.md',
    '.aioson/skills/design-system/SKILL.md',
    'aios-lite-scan.py',
    '.aios-lite/mcp/servers.md',
    '.aioson/agents/deyvin.md'
  ]) {
    await write(dir, rel, body);
    files[rel] = [fingerprint(body)];
  }
  const live = await fs.readFile(path.join(REPO, 'template/.aioson/agents/dev.md'));
  await write(dir, '.aioson/agents/dev.md', live);
  files['.aioson/agents/dev.md'] = [fingerprint(live)];

  const result = await migrateRetiredTemplateFiles(dir, { files });

  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.kept, []);
  for (const rel of Object.keys(files)) assert.equal(await exists(path.join(dir, rel)), true, `${rel} stays`);
});

test('a folder still holding a project file stays when its retired neighbour goes', async (t) => {
  const dir = await tmp(t);
  await write(dir, '.gemini/commands/aios-old.toml', 'old\n');
  await write(dir, '.gemini/commands/mine.toml', 'mine\n');

  const result = await migrateRetiredTemplateFiles(dir, { files: { '.gemini/commands/aios-old.toml': [fingerprint('old\n')] } });

  assert.deepEqual(result.removed, ['.gemini/commands/aios-old.toml']);
  assert.equal(await fs.readFile(path.join(dir, '.gemini/commands/mine.toml'), 'utf8'), 'mine\n');
});

test('the generated list names only retired paths update may take back', async () => {
  for (const rel of Object.keys(DATA.files)) {
    assert.ok(inRetirementScope(rel), `${rel} is in scope`);
    assert.equal(await exists(path.join(REPO, 'template', rel)), false, `${rel} is not shipped today`);
    assert.ok(DATA.files[rel].length > 0, `${rel} has fingerprints`);
  }
  for (const rel of NAMED) assert.ok(DATA.files[rel], `${rel} is listed`);
});

test('the generated list is current with the template history (rerun scripts/retired-template-files.js)', { skip: !fullHistory() && 'needs the full git history of template/' }, () => {
  const { retiredPaths } = require('../scripts/retired-template-files');
  assert.deepEqual(Object.keys(DATA.files).sort(), retiredPaths());
});
