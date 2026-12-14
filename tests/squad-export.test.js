'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execSync } = require('node:child_process');
const { runSquadExport } = require('../src/commands/squad-export');

async function makeTempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'aioson-squad-export-'));
}

function createCollectLogger() {
  const lines = [];
  return { lines, log(l) { lines.push(String(l)); }, error(l) { lines.push(String(l)); } };
}

async function createMinimalSquad(dir, slug) {
  const squadDir = path.join(dir, '.aioson', 'squads', slug);
  await fs.mkdir(path.join(squadDir, 'agents'), { recursive: true });
  await fs.writeFile(path.join(squadDir, 'squad.manifest.json'), JSON.stringify({ slug, name: 'Test', mode: 'content', mission: 'Test', goal: 'Test', schemaVersion: '1.0.0' }));
  await fs.writeFile(path.join(squadDir, 'agents', 'agents.md'), '# Squad\n');
  await fs.writeFile(path.join(squadDir, 'agents', 'orquestrador.md'), '# Orch\n');
}

function tarAvailable() {
  try { execSync('tar --version', { stdio: 'pipe' }); return true; } catch { return false; }
}

test('exports valid squad to tar.gz', { skip: !tarAvailable() }, async () => {
  const dir = await makeTempDir();
  await createMinimalSquad(dir, 'my-squad');
  const logger = createCollectLogger();
  const result = await runSquadExport({ args: [dir], options: { squad: 'my-squad' }, logger });
  assert.ok(result.ok);
  const outputFile = path.join(dir, '.aioson', 'squads', 'exports', 'my-squad.aios-squad.tar.gz');
  const stat = await fs.stat(outputFile);
  assert.ok(stat.size > 0, 'Export file should have content');
});

test('the export carries the package and leaves this project\'s run history behind', { skip: !tarAvailable() }, async () => {
  const dir = await makeTempDir();
  await createMinimalSquad(dir, 'my-squad');
  const squadDir = path.join(dir, '.aioson', 'squads', 'my-squad');
  await fs.mkdir(path.join(squadDir, 'sessions', 's1', 'deliveries'), { recursive: true });
  await fs.writeFile(path.join(squadDir, 'sessions', 's1', 'plan.json'), '{"goal":"a customer request"}');
  await fs.writeFile(path.join(squadDir, 'sessions', 's1', 'deliveries', 'abc.json'), '{"reply":"to a customer"}');
  await fs.mkdir(path.join(squadDir, 'agent-memory'), { recursive: true });
  await fs.writeFile(path.join(squadDir, 'agent-memory', 'writer.md'), 'what this project taught the writer');
  await fs.writeFile(path.join(squadDir, 'token-usage.json'), '{"agents":{}}');
  await fs.mkdir(path.join(squadDir, 'runtime'), { recursive: true });
  await fs.writeFile(path.join(squadDir, 'runtime', 'bundle.json'), '{}');
  const result = await runSquadExport({ args: [dir], options: { squad: 'my-squad' }, logger: createCollectLogger() });
  assert.ok(result.ok);
  const listing = execSync('tar -tzf .aioson/squads/exports/my-squad.aios-squad.tar.gz', { cwd: dir, encoding: 'utf8' });
  assert.match(listing, /my-squad\/squad\.manifest\.json/);
  assert.match(listing, /my-squad\/agents\/orquestrador\.md/);
  assert.match(listing, /my-squad\/runtime\/bundle\.json/);
  assert.doesNotMatch(listing, /sessions|token-usage|agent-memory/);
});

test('fails on nonexistent squad', async () => {
  const dir = await makeTempDir();
  const logger = createCollectLogger();
  const result = await runSquadExport({ args: [dir], options: { squad: 'ghost' }, logger });
  assert.ok(!result.ok);
  assert.ok(result.error.includes('not found'));
});

test('fails when no slug provided', async () => {
  const dir = await makeTempDir();
  const logger = createCollectLogger();
  const result = await runSquadExport({ args: [dir], options: {}, logger });
  assert.ok(!result.ok);
  assert.ok(result.error.includes('No slug'));
});
