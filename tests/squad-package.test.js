'use strict';

// A squad's folder holds two things: the squad, and what running it in this
// project left behind. Every way out of the project — squad:export,
// squad:publish and the app package of system:publish — sends the first and
// keeps the second. The run here is made by the engine's own writers, so a
// writer that changes place shows up as a file in a package.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { runSquadScaffold } = require('../src/commands/squad-scaffold');
const { runSquadExport } = require('../src/commands/squad-export');
const { runSquadMcp } = require('../src/commands/squad-mcp');
const { sessionDirectory, saveSnapshot } = require('../src/squad/plan-store');
const { preserveOutput } = require('../src/squad/delivery-artifacts');
const { recordSessionStart, recordSessionEnd } = require('../src/squad/state-manager');
const { persistAgentMemory } = require('../src/squad/learning-extractor');
const { generateRecovery } = require('../src/squad/recovery-context');
const { writeTeamConfig } = require('../src/squad/agent-teams-adapter');
const { callSquad } = require('../src/squad/inter-squad');
const { recordSessionUsage } = require('../src/lib/squad-usage');
const { saveAttachment } = require('../src/squad-dashboard/attachment-handler');
const { initHunkReview } = require('../src/squad-dashboard/hunk-review');
const { collectSystemFiles } = require('../src/lib/system-runtime-package');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');
const SLUG = 'shop';
const PRIVATE = 'PRIVATE-TO-THIS-PROJECT';
const quiet = { log() {}, warn() {}, error() {} };
const t = (key) => key;

function write(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// Every file under the squad's folder, relative to it.
function squadFiles(root) {
  const dir = path.join(root, '.aioson', 'squads', SLUG);
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();
}

async function newSquad(ctx) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-squad-package-'));
  ctx.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const born = await runSquadScaffold({ args: [root], options: { slug: SLUG, name: 'Shop', mode: 'content', json: true }, logger: quiet });
  assert.equal(born.ok, true);
  const squad = `.aioson/squads/${SLUG}`;
  write(root, `${squad}/runtime/bundle.json`, '{}');
  write(root, `${squad}/evals/latest.json`, '{"verdict":"PASS"}');
  write(root, `${squad}/tasks/answer.md`, '# Answer\n');
  return root;
}

// What a squad in use leaves in its own folder, written by the code that writes it.
async function useSquad(root) {
  const squad = `.aioson/squads/${SLUG}`;
  await recordSessionStart(root, SLUG, 'session-1', PRIVATE);
  saveSnapshot(sessionDirectory(root, SLUG, 'session-1'), { goal: PRIVATE, tasks: [] });
  await preserveOutput(root, SLUG, 'session-1', 'task-1', { reply: PRIVATE });
  await recordSessionEnd(root, SLUG, 'session-1', [{ finalStatus: 'escalated', task: { title: PRIVATE } }]);
  await persistAgentMemory(root, SLUG, [{ type: 'preference', title: PRIVATE, confidence: 'high' }], [{ task: { id: 'task-1', executor: 'writer' } }]);
  assert.equal((await generateRecovery(root, SLUG, 'writer')).ok, true);
  await writeTeamConfig(root, SLUG, { name: PRIVATE });
  assert.equal((await callSquad({ projectDir: root, from: 'other', to: SLUG, worker: 'answer', payload: { text: PRIVATE } })).status, 'queued');
  const usage = { calls: 1, models: [PRIVATE], input_tokens: 1, output_tokens: 1, cache_write_tokens: 0, cache_read_tokens: 0, total_tokens: 2 };
  recordSessionUsage(root, SLUG, 'session-1', { measured_by_executor: { writer: usage } });
  await saveAttachment(root, SLUG, 'customer.txt', PRIVATE);
  await initHunkReview(root, SLUG, 'task-1', `diff --git a/a.js b/a.js\n@@ -1 +1 @@\n-a\n+${PRIVATE}\n`);
  const configured = await runSquadMcp({
    args: [root], logger: quiet, t,
    options: { sub: 'configure', squad: SLUG, mcp: 'whatsapp', connector: 'whatsapp-business', api_token: PRIVATE, phone_id: '1' }
  });
  assert.equal(configured.ok, true);
  // Written by long-running commands and by the agents the dashboard watches.
  for (const file of ['daemon-alive.json','context-monitor.json', 'processes/writer.json', 'logs/task-1/session-1.json']) {
    write(root, `${squad}/${file}`, JSON.stringify({ note: PRIVATE }));
  }
  write(root, `${squad}/briefs/phase-1-writer.md`, PRIVATE);
  write(root, `${squad}/bus/old.json`, JSON.stringify(PRIVATE));
  write(root, `${squad}/worktrees/writer/app.js`, PRIVATE);
  write(root, `${squad}/runtime/usage.jsonl`, `${JSON.stringify({ agent: 'writer', note: PRIVATE })}\n`);
}

// squad:publish as the CLI runs it, against a store that records what arrives.
async function publish(ctx, root, extra = []) {
  const received = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      received.push(JSON.parse(body));
      response.setHeader('content-type', 'application/json');
      response.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const site = `http://127.0.0.1:${server.address().port}`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-squad-package-home-'));
  ctx.after(() => fs.rmSync(home, { recursive: true, force: true }));
  write(home, '.aioson/config.json', JSON.stringify({ aiosonTokens: { [site]: 'test-token' } }));
  try {
    const { status, stdout, stderr } = await new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, 'squad:publish', root, `--slug=${SLUG}`, `--base-url=${site}`, ...extra],
        { env: { ...process.env, HOME: home, USERPROFILE: home, AIOSON_BASE_URL: '' }, windowsHide: true });
      const out = { stdout: '', stderr: '' };
      child.stdout.on('data', (chunk) => { out.stdout += chunk; });
      child.stderr.on('data', (chunk) => { out.stderr += chunk; });
      child.on('close', (code) => resolve({ status: code, ...out }));
    });
    assert.equal(status, 0, stdout + stderr);
    return { received, stdout };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function exportedFiles(root, result) {
  const listing = spawnSync('tar', ['-tzf', result.outputFile.split(path.sep).join('/')], { cwd: root, encoding: 'utf8' }).stdout;
  const prefix = `.aioson/squads/${SLUG}/`;
  return listing.split(/\r?\n/).filter((line) => line.startsWith(prefix) && !line.endsWith('/')).map((line) => line.slice(prefix.length)).sort();
}

const tarAvailable = spawnSync('tar', ['--version']).status === 0;

test('running a squad never changes what squad:publish sends', async (ctx) => {
  const root = await newSquad(ctx);
  const born = (await publish(ctx, root)).received[0];
  const bornFiles = Object.keys(born.files).sort();
  assert.deepEqual(bornFiles, squadFiles(root).filter((file) => file !== 'STATE.md').map((file) => `squad/${file}`), 'a new squad travels whole, but for its empty session history');

  await useSquad(root);
  assert.ok(squadFiles(root).length > bornFiles.length + 15, 'the run did leave files in the folder');
  const { received, stdout } = await publish(ctx, root);
  assert.equal(received.length, 1);
  assert.deepEqual(Object.keys(received[0].files).sort(), bornFiles);
  assert.equal(received[0].hash, born.hash);
  assert.doesNotMatch(JSON.stringify(received[0]), new RegExp(PRIVATE));
  // The person reads what stayed, the connector settings included.
  for (const entry of ['sessions', 'agent-memory', 'integrations', 'runtime/usage.jsonl', 'tasks/task-1/hunk-review.json']) assert.ok(stdout.includes(entry), `${entry}\n${stdout}`);
});

test('squad:publish --dry-run answers what stays in the project and sends nothing', async (ctx) => {
  const root = await newSquad(ctx);
  await useSquad(root);
  const { received, stdout } = await publish(ctx, root, ['--dry-run', '--json']);
  assert.deepEqual(received, []);
  const answer = JSON.parse(stdout);
  assert.ok(answer.leftOut.includes('integrations') && answer.leftOut.includes('sessions'));
  assert.ok(!answer.leftOut.includes('learnings'), 'what the squad learned is the squad');
});

test('squad:export packs the same files as squad:publish', { skip: !tarAvailable }, async (ctx) => {
  const root = await newSquad(ctx);
  await useSquad(root);
  const sent = Object.keys((await publish(ctx, root)).received[0].files).map((file) => file.slice('squad/'.length)).sort();
  const result = await runSquadExport({ args: [root], options: { squad: SLUG }, logger: quiet });
  assert.equal(result.ok, true);
  assert.deepEqual(exportedFiles(root, result), sent);
  assert.ok(result.leftOut.includes('integrations'));
});

test('an app package carries its squads without what running them here left behind', async (ctx) => {
  const root = await newSquad(ctx);
  write(root, 'package.json', JSON.stringify({ name: 'app', version: '1.0.0', scripts: { start: 'node index.js' } }));
  write(root, 'index.js', 'module.exports = 1;\n');
  const before = {};
  for (const buildMode of [false, true]) before[buildMode] = Object.keys((await collectSystemFiles(root, { buildMode })).files).sort();
  assert.ok(before.true.includes(`.aioson/squads/${SLUG}/squad.manifest.json`));
  await useSquad(root);
  for (const buildMode of [false, true]) {
    const { files, excluded } = await collectSystemFiles(root, { buildMode });
    assert.deepEqual(Object.keys(files).sort(), before[buildMode]);
    assert.ok(excluded.some((item) => item.path === `.aioson/squads/${SLUG}/integrations` && item.reason === 'squad state of this project'), 'what stayed is reported');
  }

  // build-options.json is where the author names what the app needs: a path named there travels.
  write(root, '.aioson/build-options.json', JSON.stringify({ include: [`squads/${SLUG}/briefs`] }));
  const named = await collectSystemFiles(root, { buildMode: true });
  assert.deepEqual(Object.keys(named.files).filter((file) => !before.true.includes(file)), [`.aioson/squads/${SLUG}/briefs/phase-1-writer.md`]);
});
