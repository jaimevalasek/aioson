'use strict';

/**
 * OBS-5e08cf — operator-memory writes never share a temp file.
 *
 * Every write of the operator store (a proposal, a decision, the MEMORY.md
 * index, the conflict/decay/sweep state) went through one fixed
 * `<file>.tmp`. A second writer of the same file landing between the first
 * one's write and its rename overwrote that temp; the first rename then moved
 * the other writer's content or failed with ENOENT, and the write was lost.
 * op:migrate also wrote decisions and regenerated the index outside the store
 * lock that every other op:* writer holds (store-lock.js).
 *
 * The interleaving tests are deterministic: the second writer runs from
 * inside the first one's rename. The process tests run real processes at once.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-om-atomic-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.AIOSON_OPERATOR_ID = 'atomic-writes-bot';
delete process.env.AIOSON_OPERATOR_MEMORY;
delete process.env.AIOSON_PROJECT_REGISTRY;

const REPO = path.join(__dirname, '..');
const { ensureStorageTree, getStorageRoot, openIndexDb, recordIdentityActivity } = require('../src/operator-memory/storage');
const { writeProposal, readProposal, proposalPath } = require('../src/operator-memory/proposal');
const { readDecision, decisionPath, serializeDecision, reinforceDecision } = require('../src/operator-memory/decision');
const { regenerateIndex, loadMemoryIndex, indexPath } = require('../src/operator-memory/index-md');
const { saveConflictState } = require('../src/operator-memory/conflict');
const { saveDecayState } = require('../src/operator-memory/decay');
const { sweepStore } = require('../src/operator-memory/housekeeping');
const { withStoreLock } = require('../src/operator-memory/store-lock');
const { deriveSlug } = require('../src/operator-memory/slug');
const { runOpMigrate } = require('../src/commands/op-migrate');

const silent = () => ({ log: () => {}, error: () => {}, warn: () => {} });

function useIdentity(identity) {
  process.env.AIOSON_OPERATOR_ID = identity;
  ensureStorageTree(identity);
  return identity;
}

function proposalRecord(slug, quotes) {
  const at = new Date().toISOString();
  return { slug, signal_type: 'confirmation', detected_count: quotes.length, first_detected: at, last_detected: at, quotes, proposal: slug, source_agent: 'dev', proposal_fingerprint: 'f' };
}

function seedDecision(identity, slug) {
  const at = new Date().toISOString();
  fs.writeFileSync(decisionPath(identity, slug), serializeDecision({
    slug, signal_type: 'correction', promoted_at: at, last_reinforced: at, reinforcement_count: 0,
    category: 'default', source_agent: 'dev', quotes: ['sim'], body: slug, title: slug, scope: 'operator'
  }));
}

// Every `*.tmp` left anywhere in the store.
function tempsLeft(root) {
  return fs.readdirSync(root, { recursive: true }).map(String).filter((name) => name.endsWith('.tmp'));
}

// Runs `write`; the first time it renames onto `target`, `intruder` writes the
// same file first — a second writer landing between the first one's write and
// its rename, the window parallel lanes hit.
function withIntruder(target, intruder, write) {
  const rename = fs.renameSync;
  fs.renameSync = function renameAfterIntruder(from, to) {
    if (path.resolve(String(to)) === path.resolve(target)) {
      fs.renameSync = rename;
      intruder();
    }
    return rename.call(fs, from, to);
  };
  try {
    return write();
  } finally {
    fs.renameSync = rename;
  }
}

// Every [from, to] renamed while `action` runs.
function spyRenames(action) {
  const rename = fs.renameSync;
  const seen = [];
  fs.renameSync = function recordRename(from, to) {
    seen.push([path.resolve(String(from)), path.resolve(String(to))]);
    return rename.call(fs, from, to);
  };
  try {
    action();
  } finally {
    fs.renameSync = rename;
  }
  return seen;
}

// Child processes released together at `startAt`, each with the sandbox home.
// Their modules load before the release, so the writes under test overlap.
function runTogether(scripts, identity) {
  const env = { ...process.env, HOME: TEST_HOME, USERPROFILE: TEST_HOME, AIOSON_OPERATOR_ID: identity };
  const startAt = Date.now() + 2500;
  return Promise.all(scripts.map((body) => new Promise((resolve, reject) => {
    const lines = body.split('\n');
    const load = lines.filter((line) => line.includes('require(')).join('\n');
    const act = lines.filter((line) => !line.includes('require(')).join('\n');
    const script = `${load}\nconst wait = ${startAt} - Date.now(); setTimeout(async () => { ${act} }, wait < 0 ? 0 : wait);`;
    const child = spawn(process.execPath, ['-e', script], { cwd: REPO, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`child exited ${code}: ${err}`))));
  })));
}

function makeProfileProject(name, field) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aioson-atomic-${name}-`));
  fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'context', 'user-profile.md'), `---\n${field}\n---\n\n# User Profile\n`, 'utf8');
  return dir;
}

function makeCheckout(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `aioson-atomic-${name}-`));
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/acme/${name}.git\n`);
  return dir;
}

test('a proposal written again mid-write keeps the first write whole and its rename succeeds', () => {
  const identity = useIdentity('atomic-proposal-bot');
  const slug = 'rodar-lint-antes-do-commit';
  writeProposal(identity, proposalRecord(slug, ['primeira']));
  withIntruder(
    proposalPath(identity, slug),
    () => writeProposal(identity, proposalRecord(slug, ['intrusa'])),
    () => writeProposal(identity, proposalRecord(slug, ['primeira', 'segunda']))
  );
  assert.deepEqual(readProposal(identity, slug).quotes, ['primeira', 'segunda']);
  assert.deepEqual(tempsLeft(getStorageRoot(identity)), []);
});

test('a decision rewritten again mid-write keeps the first rewrite whole and its rename succeeds', () => {
  const identity = useIdentity('atomic-decision-bot');
  const slug = 'usar-pnpm-no-monorepo';
  seedDecision(identity, slug);
  withIntruder(
    decisionPath(identity, slug),
    () => reinforceDecision(identity, slug, { quote: 'intrusa' }),
    () => reinforceDecision(identity, slug, { quote: 'segunda' })
  );
  const decision = readDecision(identity, slug);
  assert.deepEqual(decision.quotes, ['sim', 'segunda']);
  assert.equal(Number(decision.reinforcement_count), 1);
  assert.deepEqual(tempsLeft(getStorageRoot(identity)), []);
});

test('the MEMORY.md index regenerated again mid-write still lands and lists every decision', () => {
  const identity = useIdentity('atomic-index-bot');
  for (const slug of ['usar-pnpm', 'rodar-lint']) seedDecision(identity, slug);
  withIntruder(indexPath(identity), () => regenerateIndex(identity), () => regenerateIndex(identity));
  assert.deepEqual(loadMemoryIndex(identity).entries.map((entry) => entry.slug).sort(), ['rodar-lint', 'usar-pnpm']);
  assert.deepEqual(tempsLeft(getStorageRoot(identity)), []);
});

test('every store write uses a temp file of its own, beside its target, and leaves none behind', () => {
  const identity = useIdentity('atomic-spy-bot');
  seedDecision(identity, 'usar-pnpm');
  const renames = spyRenames(() => {
    for (let round = 0; round < 2; round += 1) {
      writeProposal(identity, proposalRecord('rodar-testes', [`q${round}`]));
      reinforceDecision(identity, 'usar-pnpm');
      regenerateIndex(identity);
      saveConflictState(identity, { [`k${round}`]: new Date().toISOString() });
      saveDecayState(identity, { [`k${round}`]: new Date().toISOString() });
      sweepStore(identity, { force: true });
    }
  });
  const root = path.resolve(getStorageRoot(identity));
  const store = renames.filter(([, to]) => to.startsWith(root + path.sep));
  const targets = new Set(store.map(([, to]) => path.basename(to)));
  for (const file of ['rodar-testes.md', 'usar-pnpm.md', 'MEMORY.md', '_housekeeping.json']) assert.ok(targets.has(file), `${file} was written`);
  assert.ok(targets.size >= 6, [...targets].join(', '));
  const temps = store.map(([from]) => from);
  assert.equal(new Set(temps).size, temps.length, `two writes shared a temp file: ${temps.map((t) => path.basename(t)).join(', ')}`);
  for (const [from, to] of store) {
    // Same folder: the rename never crosses a volume, so it stays atomic.
    assert.equal(path.dirname(from), path.dirname(to), from);
    assert.ok(path.basename(from).startsWith(`${path.basename(to)}.`) && from.endsWith('.tmp'), from);
  }
  assert.deepEqual(tempsLeft(root), []);
});

test('op:migrate writes into the store only under the store lock', async () => {
  const identity = useIdentity('atomic-migrate-bot');
  const project = makeProfileProject('migrate-lock', 'verbosity: terse');
  const slug = deriveSlug('verbosity: terse');
  let pending;
  await withStoreLock(identity, async () => {
    pending = runOpMigrate({ args: [project], options: { json: true }, logger: silent() });
    await delay(500);
    assert.equal(fs.existsSync(decisionPath(identity, slug)), false, 'op:migrate wrote a decision while another command held the store lock');
  });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.migrated, 1);
  assert.ok(readDecision(identity, slug));
  assert.ok(loadMemoryIndex(identity).entries.some((entry) => entry.slug === slug), 'the index lists the migrated decision');
});

test('six processes regenerating one index at once: every rename succeeds, the index stays whole, no temp is left', async () => {
  const identity = useIdentity('atomic-regen-bot');
  const slugs = ['rodar-lint', 'sem-emojis', 'usar-pnpm'];
  for (const slug of slugs) seedDecision(identity, slug);
  const body = `
    const { regenerateIndex } = require(${JSON.stringify(path.join(REPO, 'src', 'operator-memory', 'index-md.js'))});
    for (let i = 0; i < 40; i += 1) regenerateIndex(${JSON.stringify(identity)});
  `;
  await runTogether(Array.from({ length: 6 }, () => body), identity);
  assert.deepEqual(loadMemoryIndex(identity).entries.map((entry) => entry.slug).sort(), slugs);
  assert.deepEqual(tempsLeft(getStorageRoot(identity)), []);
});

test('a promotion waits for another session writing the shared FTS database instead of failing', async () => {
  const identity = useIdentity('atomic-sqlite-bot');
  const slug = 'rodar-testes-antes-do-push';
  writeProposal(identity, proposalRecord(slug, ['sim', 'de novo']));
  const script = [
    `const { readProposal } = require(${JSON.stringify(path.join(REPO, 'src', 'operator-memory', 'proposal.js'))});`,
    `const { promoteProposal } = require(${JSON.stringify(path.join(REPO, 'src', 'operator-memory', 'decision.js'))});`,
    `const proposal = readProposal(${JSON.stringify(identity)}, ${JSON.stringify(slug)});`,
    "process.stdout.write('ready\\n');",
    `promoteProposal({ identity: ${JSON.stringify(identity)}, proposal });`
  ].join('\n');
  // Another session (op:capture records the operator before taking the store
  // lock) holds the write lock of the shared _index.sqlite while this one promotes.
  const db = openIndexDb();
  let exit;
  try {
    db.exec('BEGIN IMMEDIATE');
    recordIdentityActivity(db, { identity: 'another-session-bot', source: 'test' });
    exit = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], { cwd: REPO, env: { ...process.env, HOME: TEST_HOME, USERPROFILE: TEST_HOME }, stdio: ['ignore', 'pipe', 'pipe'] });
      let err = '';
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('ready')) setTimeout(() => { if (db.inTransaction) db.exec('COMMIT'); }, 400);
      });
      child.on('error', reject);
      child.on('exit', (code) => resolve({ code, err }));
    });
  } finally {
    if (db.inTransaction) db.exec('COMMIT');
    db.close();
  }
  assert.equal(exit.code, 0, exit.err);
  assert.ok(readDecision(identity, slug), 'the decision was promoted');
  assert.equal(readProposal(identity, slug), null);
});

test('captures and migrations from parallel sessions all land in the store and in its index', async () => {
  const identity = useIdentity('atomic-parallel-bot');
  const checkout = makeCheckout('parallel');
  const capture = (proposal) => `
    const { runOpCapture } = require(${JSON.stringify(path.join(REPO, 'src', 'commands', 'op-capture.js'))});
    const result = await runOpCapture({ args: [${JSON.stringify(checkout)}], options: { json: true, signal: 'correction', quote: ${JSON.stringify(proposal)}, proposal: ${JSON.stringify(proposal)}, 'source-agent': 'dev' }, logger: { log() {}, error() {}, warn() {} } });
    if (!result.ok) { console.error(JSON.stringify(result)); process.exit(1); }
  `;
  const migrate = (field) => `
    const { runOpMigrate } = require(${JSON.stringify(path.join(REPO, 'src', 'commands', 'op-migrate.js'))});
    const result = await runOpMigrate({ args: [${JSON.stringify(makeProfileProject('parallel-migrate', field))}], options: { json: true }, logger: { log() {}, error() {}, warn() {} } });
    if (!result.ok || result.migrated !== 1) { console.error(JSON.stringify(result)); process.exit(1); }
  `;
  await runTogether([
    capture('Usar pnpm em vez de npm para instalar as dependências'),
    capture('Escrever as mensagens de commit sempre em inglês'),
    capture('Manter os testes de integração fora da pasta src'),
    capture('Abrir o pull request só depois do lint passar'),
    migrate('verbosity: terse'),
    migrate('ui_style: minimal')
  ], identity);
  const root = getStorageRoot(identity);
  const decisions = fs.readdirSync(path.join(root, 'decisions')).filter((file) => file.endsWith('.md')).map((file) => file.slice(0, -3)).sort();
  assert.equal(decisions.length, 6, decisions.join(', '));
  assert.deepEqual(loadMemoryIndex(identity).entries.map((entry) => entry.slug).sort(), decisions);
  assert.deepEqual(tempsLeft(root), []);
});
