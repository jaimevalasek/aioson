'use strict';

// Second QA pass on the validator timeout recovery:
// - the owner's way out when the timed-out command itself had to change
//   (`--release="<reason>" --accept-contract`, on record), through the real
//   CLI and a real harness:check;
// - whitespace is not a contract change, a weakened command still is;
// - a feature QA sent back to DEV, or a registry slug with `_`, still recovers;
// - every refusal of the PASS says what to run, and every release stays on record.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runHarnessInit, runHarnessApplyValidation, runHarnessRecovery } = require('../src/commands/harness');
const { acquireLock } = require('../src/dossier/lock');
const { createTranslator } = require('../src/i18n');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');
const HOST_ENV = /^(CLAUDE|CODEX|OPENCODE|ANTIGRAVITY|AIOSON_LIVE|AIOSON_PLAY|AIOSON_PARENT|AIOSON_FEATURE)/i;
const TEMP_HOME = fsSync.mkdtempSync(path.join(os.tmpdir(), 'aioson-qa2-home-'));
test.after(() => fsSync.rmSync(TEMP_HOME, { recursive: true, force: true }));
const logger = { log() {}, error() {} };
const { t } = createTranslator('en');

function hostEnv(vars = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !HOST_ENV.test(name)));
  return { ...env, HOME: TEMP_HOME, USERPROFILE: TEMP_HOME, AIOSON_PROJECT_REGISTRY: 'false', AIOSON_OPERATOR_MEMORY: 'false',
    AIOSON_OUTCOME_SHARE: 'off', AIOSON_LIVE_SESSION_KEY: 'none', ...vars };
}

// Only the named host variables: the runner's own chat ids never leak in.
function useChat(tc, vars = {}) {
  const original = process.env;
  process.env = hostEnv(vars);
  tc.after(() => { process.env = original; });
  return (next) => { process.env = hostEnv(next); };
}

async function project(tc, { slug = 'editor', status = 'in_progress' } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-qa2-recovery-'));
  tc.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const ctx = path.join(dir, '.aioson', 'context');
  await fs.mkdir(ctx, { recursive: true });
  await fs.writeFile(path.join(dir, '.aioson', 'config.md'), '# Project\n');
  await fs.writeFile(path.join(ctx, 'features.md'), `# Features\n\n| slug | status | started | completed |\n|---|---|---|---|\n| ${slug} | ${status} | 2026-12-01 | — |\n`);
  await runHarnessInit({ args: [dir], options: { slug }, logger, t });
  return { dir, slug, plan: path.join(dir, '.aioson', 'plans', slug) };
}

// ── Through the real CLI and a real harness:check ───────────────────────────

test('the owner accepts a changed contract on record with --release --accept-contract, and the PASS still needs the complete fresh check', { timeout: 180000 }, async tc => {
  const p = await project(tc);
  // The timed-out command is the defect: it never exits on its own (a watch mode).
  await fs.writeFile(path.join(p.dir, 'build.js'), "if (process.argv.includes('--watch')) setInterval(() => {}, 1000);\nelse console.log('built');\n");
  const contractPath = path.join(p.plan, 'harness-contract.json');
  const contract = JSON.parse(await fs.readFile(contractPath, 'utf8'));
  contract.criteria = [{ ...contract.criteria[0], id: 'RG-build', verification: 'node build.js --watch' },
    { ...contract.criteria[0], id: 'RG-unit', verification: 'node --version' }];
  await fs.writeFile(contractPath, JSON.stringify(contract, null, 2));
  const run = (argv, chat) => {
    const result = spawnSync(process.execPath, [CLI, ...argv, '--json'], { env: hostEnv(chat), encoding: 'utf8', timeout: 120000 });
    return JSON.parse(result.stdout);
  };
  const validator = { CODEX_THREAD_ID: 'validator' };
  const owner = { CODEX_THREAD_ID: 'owner' };
  const check = () => {
    run(['harness:check', p.dir, `--slug=${p.slug}`, '--timeout=1500'], owner);
    return JSON.parse(fsSync.readFileSync(path.join(p.plan, 'last-check-output.json'), 'utf8'));
  };
  const apply = (passed, flags, chat) => {
    fsSync.writeFileSync(path.join(p.plan, 'last-validator-output.json'), JSON.stringify({ phase: 1, validation_at: new Date().toISOString(),
      overall_score: passed ? 1 : 0, ready_for_done_gate: passed,
      results: (passed ? ['RG-build', 'RG-unit'] : ['RG-build']).map((id) => ({ id, passed, reason: passed ? null : 'Timed out.' })) }));
    return run(['harness:apply-validation', p.dir, `--slug=${p.slug}`, ...flags], chat);
  };
  const packet = () => JSON.parse(fsSync.readFileSync(path.join(p.plan, 'validator-recovery.json'), 'utf8'));

  const timedOut = check();
  assert.equal(timedOut.checks.find((item) => item.id === 'RG-build').timedOut, true);
  const follow = apply(false, ['--recover', `--checked-at=${timedOut.checked_at}`], validator).recovery;
  assert.equal(follow.action, 'invoke');
  assert.equal(run(['harness:recovery', p.dir, `--slug=${p.slug}`, `--ticket=${follow.ticket}`, '--claim=dev'], { CODEX_THREAD_ID: 'dev' }).ok, true);

  // The owner decides the one-shot command is the contract.
  contract.criteria[0].verification = 'node build.js';
  await fs.writeFile(contractPath, JSON.stringify(contract, null, 2));
  const plain = run(['harness:recovery', p.dir, `--slug=${p.slug}`, '--release=the DEV chat was closed'], owner);
  assert.equal(plain.ok, true);
  assert.deepEqual(plain.contract_changed, ['RG-build']);
  assert.match(plain.hint, /--release="<reason>" --accept-contract/);
  assert.equal(packet().contract['RG-build'], 'node build.js --watch', 'a plain release keeps the baseline');
  const green = check();
  assert.equal(green.ok, true);
  const refused = apply(true, [`--checked-at=${green.checked_at}`], owner);
  assert.equal(refused.error, 'contract_changed');
  assert.match(refused.hint, new RegExp(`harness:recovery \\. --slug=${p.slug} --release="<reason>" --accept-contract`));

  assert.equal(run(['harness:recovery', p.dir, `--slug=${p.slug}`, '--accept-contract'], owner).reason, 'release_reason_required');
  const accepted = run(['harness:recovery', p.dir, `--slug=${p.slug}`, '--release=watch mode never exits; the one-shot build is the contract', '--accept-contract'], owner);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.contract_changed, undefined);
  assert.deepEqual(accepted.contract_accepted, { criteria: ['RG-build'], previous: { 'RG-build': 'node build.js --watch' } });
  assert.deepEqual(packet().contract, { 'RG-build': 'node build.js', 'RG-unit': 'node --version' });
  assert.deepEqual(packet().releases.map((entry) => entry.note), ['the DEV chat was closed', 'watch mode never exits; the one-shot build is the contract']);
  assert.ok(packet().releases[1].by && packet().releases[1].contract_accepted);

  // Acceptance never stands in for the recheck: the green run before it is not fresh enough.
  assert.equal(apply(true, [], owner).error, 'fresh_validation_required');
  const fresh = check();
  const passed = apply(true, [`--checked-at=${fresh.checked_at}`], owner);
  assert.equal(passed.ok, true, JSON.stringify(passed));
  assert.equal(fsSync.existsSync(path.join(p.plan, 'validator-recovery.json')), false);
});

// ── In process, on hand-written check reports ───────────────────────────────

const checkedAt = '2026-01-01T00:00:00Z';
const rechecked = '2026-01-02T00:00:00Z';
const timedOutCheck = { id: 'RG-build', ok: false, timedOut: true, command: 'npm test', durationMs: 300005, stdout: '', stderr: '' };
const fail = { phase: 1, validation_at: '2026-01-01T00:01:00Z', overall_score: 0, ready_for_done_gate: false,
  results: [{ id: 'RG-build', passed: false, reason: 'Timed out.' }] };

async function fixture(tc, options = {}) {
  const p = await project(tc, options);
  const write = (name, value) => fs.writeFile(path.join(p.plan, name), JSON.stringify(value));
  const contract = JSON.parse(await fs.readFile(path.join(p.plan, 'harness-contract.json'), 'utf8'));
  contract.criteria = [{ ...contract.criteria[0], id: 'RG-build', verification: 'npm test' },
    { ...contract.criteria[0], id: 'RG-lint', verification: 'npm run lint' }];
  await write('harness-contract.json', contract);
  await write('last-check-output.json', { slug: p.slug, checked_at: checkedAt, integrity: { ok: true }, checks: [timedOutCheck, { id: 'RG-lint', ok: true, command: 'npm run lint' }] });
  const apply = async (flags = {}, output = fail) => {
    await write('last-validator-output.json', output);
    return runHarnessApplyValidation({ args: [p.dir], logger, t, options: { slug: p.slug, json: true, recover: true, 'checked-at': checkedAt, ...flags } });
  };
  const recover = (flags) => runHarnessRecovery({ args: [p.dir], logger, options: { slug: p.slug, json: true, ...flags } });
  const setCommands = (build, lint) => write('harness-contract.json', { ...contract, criteria: [{ ...contract.criteria[0], verification: build }, { ...contract.criteria[1], verification: lint }] });
  const greenCheck = (build = 'npm test', lint = 'npm run lint') => write('last-check-output.json', { slug: p.slug, checked_at: rechecked, ok: true, integrity: { ok: true },
    checks: [{ ...timedOutCheck, command: build, ok: true, timedOut: false }, { id: 'RG-lint', ok: true, command: lint }] });
  const pass = { ...fail, validation_at: '2026-01-02T00:05:00Z', overall_score: 1, ready_for_done_gate: true,
    results: [{ id: 'RG-build', passed: true }, { id: 'RG-lint', passed: true }] };
  const packet = async () => JSON.parse(await fs.readFile(path.join(p.plan, 'validator-recovery.json'), 'utf8'));
  return { ...p, write, apply, recover, setCommands, greenCheck, pass, packet };
}

test('whitespace around or inside a command is not a contract change; a changed command of any criterion still is', async tc => {
  const f = await fixture(tc);
  useChat(tc, { CODEX_THREAD_ID: 'validator' });
  await f.apply();
  await f.recover({ release: 'owner takes over' });
  await f.setCommands('  npm   test ', 'npm run lint\t');
  await f.greenCheck('  npm   test ', 'npm run lint\t');
  assert.equal((await f.apply({ recover: false, 'checked-at': rechecked }, f.pass)).ok, true);

  const g = await fixture(tc);
  await g.apply();
  await g.recover({ release: 'owner takes over' });
  // RG-lint never timed out: weakening it still proves nothing.
  await g.setCommands('npm test', 'node --version');
  await g.greenCheck('npm test', 'node --version');
  const refused = await g.apply({ recover: false, 'checked-at': rechecked }, g.pass);
  assert.equal(refused.error, 'contract_changed');
  assert.match(refused.hint, /--accept-contract/);
});

test('an accepted contract that drops the timed-out criterion passes on the complete fresh check of the criteria left', async tc => {
  const f = await fixture(tc);
  useChat(tc, { CODEX_THREAD_ID: 'validator' });
  await f.apply();
  const contract = JSON.parse(await fs.readFile(path.join(f.plan, 'harness-contract.json'), 'utf8'));
  await f.write('harness-contract.json', { ...contract, criteria: [contract.criteria[1]] });
  const accepted = await f.recover({ release: 'the build criterion moved to the next phase', 'accept-contract': true });
  assert.deepEqual(accepted.contract_accepted.criteria, ['RG-build']);
  await f.write('last-check-output.json', { slug: f.slug, checked_at: rechecked, ok: true, integrity: { ok: true }, checks: [{ id: 'RG-lint', ok: true, command: 'npm run lint' }] });
  const passed = await f.apply({ recover: false, 'checked-at': rechecked }, { ...f.pass, results: [{ id: 'RG-lint', passed: true }] });
  assert.equal(passed.ok, true, JSON.stringify(passed));
});

test('a refused PASS without a fresh check names the harness:check and --checked-at to run', async tc => {
  const f = await fixture(tc);
  useChat(tc, { CODEX_THREAD_ID: 'validator' });
  await f.apply();
  await f.recover({ release: 'owner takes over' });
  const refused = await f.apply({ recover: false, 'checked-at': undefined }, f.pass);
  assert.equal(refused.error, 'fresh_validation_required');
  assert.match(refused.hint, /aioson harness:check \. --slug=editor/);
  assert.match(refused.hint, /--checked-at=/);
});

test('every release stays on record, newest last, including one written before the history existed', async tc => {
  const f = await fixture(tc);
  useChat(tc, { CODEX_THREAD_ID: 'validator' });
  await f.apply();
  // A packet released by 1.94.0: `stopped` only.
  const legacy = { ...(await f.packet()), stage: 'stopped', stopped: { reason: 'released', note: 'first owner note', at: '2026-12-15T10:00:00.000Z', by: 'chat:a', previous_stage: 'dev' } };
  await f.write('validator-recovery.json', legacy);
  await f.recover({ release: 'second note' });
  const third = await f.recover({ release: 'third note' });
  assert.deepEqual(third.releases.map((entry) => entry.note), ['first owner note', 'second note', 'third note']);
  assert.equal((await f.packet()).stopped.note, 'third note');
  assert.equal((await f.packet()).stopped.previous_stage, 'dev');
  assert.ok((await f.packet()).releases.every((entry) => entry.at && 'by' in entry));
});

test('a feature QA sent back to DEV, or written with a registry alias, still recovers from a validator timeout; a closed one does not', async tc => {
  useChat(tc, { CODEX_THREAD_ID: 'validator' });
  for (const [status, action] of [['qa_failed', 'invoke'], ['qa_blocked', 'invoke'], ['in-progress', 'invoke'], ['done', 'stop'], ['paused', 'stop']]) {
    const f = await fixture(tc, { status });
    const recovery = (await f.apply()).recovery;
    assert.equal(recovery.action, action, `${status}: ${JSON.stringify(recovery)}`);
    if (action === 'stop') assert.equal(recovery.reason, 'feature_inactive');
  }
});

test('a registry slug with `_` recovers end to end; a slug that is no feature is refused by name', async tc => {
  const f = await fixture(tc, { slug: 'user_auth' });
  const chat = useChat(tc, { CODEX_THREAD_ID: 'validator' });
  const follow = (await f.apply()).recovery;
  assert.equal(follow.action, 'invoke', JSON.stringify(follow));
  chat({ CODEX_THREAD_ID: 'dev' });
  assert.equal((await f.recover({ ticket: follow.ticket, claim: 'dev' })).ok, true);
  assert.equal((await f.recover({ ticket: follow.ticket, recheck: true })).ok, true);
  chat({ CODEX_THREAD_ID: 'validator-recheck' });
  assert.equal((await f.recover({ ticket: follow.ticket, claim: 'validator' })).ok, true);
  await f.greenCheck();
  assert.equal((await f.apply({ ticket: follow.ticket, 'checked-at': rechecked }, f.pass)).ok, true);

  for (const slug of ['../user_auth', 'User Auth', '']) {
    const refused = await runHarnessRecovery({ args: [f.dir], logger, options: { slug, release: 'x', json: true } });
    assert.equal(refused.reason, 'invalid_feature');
    assert.match(refused.hint, /--slug=<feature>/);
  }
});

// ── The dossier lock ─────────────────────────────────────────────────────────

test('a dossier lock taken by a new writer after the judged holder released and exited is never removed', async tc => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-qa2-dossier-lock-'));
  tc.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const lockPath = path.join(dir, '.dossier.lock');
  const payload = (pid) => JSON.stringify({ pid, section: 'agent-trail', acquired_at: new Date().toISOString() });
  fsSync.writeFileSync(lockPath, payload(111));
  const warnings = [];
  // Between this contender's read of holder 111 and its liveness check, 111
  // releases and exits, and writer 222 takes the lock.
  const isAlive = (pid) => {
    if (pid === 111 && fsSync.readFileSync(lockPath, 'utf8').includes('"pid":111')) {
      fsSync.unlinkSync(lockPath);
      fsSync.writeFileSync(lockPath, payload(222));
      return false;
    }
    return pid === 222;
  };
  await assert.rejects(acquireLock(dir, 'agent-trail', { isAlive, timeoutMs: 300, pollIntervalMs: 20, onWarn: (message) => warnings.push(message) }),
    { code: 'EDOSSIERLOCK' });
  assert.match(fsSync.readFileSync(lockPath, 'utf8'), /"pid":222/, 'the new writer keeps its lock');
  assert.deepEqual(warnings, []);
  assert.deepEqual(fsSync.readdirSync(dir), ['.dossier.lock'], 'nothing is left aside');

  // A lock whose holder really died is still taken over.
  fsSync.writeFileSync(lockPath, payload(333));
  const release = await acquireLock(dir, 'agent-trail', { isAlive: () => false, timeoutMs: 300, pollIntervalMs: 20, onWarn: (message) => warnings.push(message) });
  assert.match(fsSync.readFileSync(lockPath, 'utf8'), new RegExp(`"pid":${process.pid}`));
  assert.equal(warnings.length, 1);
  await release();
});
