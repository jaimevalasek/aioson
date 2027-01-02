'use strict';

// A harness contract is closed by its own commands; the Validator is called
// only for what no command answers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { doneGate, whyValidator, unreadProofs } = require('../src/harness/done-gate');
const { runFeatureClose } = require('../src/commands/feature-close');

const logger = { log() {}, error() {}, warn() {} };
const GREEN = 'node -e "process.exit(0)"';
const command = (id, verification = GREEN) => ({ id, description: id, binary: true, verification });
const progress = extra => ({ feature: 'demo', phase: 1, status: 'in_progress', completed_steps: [], last_error: null, circuit_state: 'CLOSED', iterations: 0, consecutive_errors: 0, ready_for_done_gate: false, ...extra });

function feature(t, criteria, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-done-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const write = (relative, value) => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), typeof value === 'string' ? value : JSON.stringify(value));
  };
  write('.aioson/plans/demo/harness-contract.json', { feature: 'demo', contract_mode: 'BALANCED', governor: { max_steps: 50, error_streak_limit: 5 }, criteria });
  write('.aioson/plans/demo/progress.json', progress(extra));
  write('.aioson/context/spec-demo.md', '---\nversion: 1\n---\n# Spec\n');
  const close = options => runFeatureClose({ args: [root], options: { json: true, feature: 'demo', verdict: 'PASS', ...options }, logger });
  return { root, write, close, plan: path.join(root, '.aioson/plans/demo') };
}

test('a contract whose criteria are all commands needs no verdict of the Validator', async t => {
  const { plan } = feature(t, [command('C1'), { id: 'SG-wired', binary: true, must_match: ['x'], files: ['a'] }]);
  assert.deepEqual(doneGate(plan), { ok: true, by: 'checks', judged: [], refused: [] });
  const only = feature(t, [command('C1'), command('C2')]);
  const closed = await only.close();
  assert.equal(closed.ok, true, closed.error);
  assert.ok(closed.updates.some(line => /harness done gate: PASSED \(every criterion is a command/.test(line)));
});

test('a red command still blocks, with no Validator to blame', async t => {
  const { close } = feature(t, [command('C1'), command('C2', 'node -e "process.exit(1)"')]);
  const closed = await close();
  assert.equal(closed.ok, false);
  assert.deepEqual(closed.blockers.map(item => item.gate), ['harness_contract']);
});

test('a criterion without a command is what the Validator is for, and the gate names it', async t => {
  const { plan, close } = feature(t, [command('C1'), { id: 'C7', description: 'reads well', binary: true }, { id: 'C8', description: 'advice', binary: false }]);
  const gate = doneGate(plan);
  assert.deepEqual([gate.ok, gate.judged], [false, ['C7']], 'an advisory criterion asks for nobody');
  assert.equal(whyValidator(gate), 'C7 has no command in the contract, so the Validator judges it');
  const closed = await close();
  assert.equal(closed.reason, 'harness_done_gate_blocked');
  assert.match(closed.error, /C7 has no command in the contract/);
});

test('a refusal of the Validator stands until a command or the Validator answers it', t => {
  const verdict = (...failed) => ({ overall_score: 0, ready_for_done_gate: false, results: [...failed.map(id => ({ id, passed: false, reason: 'no' })), { id: 'C9', passed: true }] });
  const { plan, write } = feature(t, [command('C1')]);
  write('.aioson/plans/demo/validator-runs/2026-12-01.json', verdict('contract-integrity'));
  assert.deepEqual(doneGate(plan).refused, ['contract-integrity']);
  assert.match(whyValidator(doneGate(plan)), /refused contract-integrity, and no command of the contract answers that/);
  write('.aioson/plans/demo/validator-runs/2026-12-02.json', verdict('C1'));
  assert.equal(doneGate(plan).ok, true, 'the command that was red is what answers, and it is green now');
  const noted = feature(t, [command('C1')], { last_error: 'contract-integrity: the smoke is a unit test' });
  assert.deepEqual(doneGate(noted.plan).refused, ['contract-integrity']);
  assert.equal(doneGate(feature(t, [command('C1')], { ready_for_done_gate: true }).plan).by, 'validator');
  assert.equal(doneGate(feature(t, []).plan).ok, false, 'a contract that checks nothing proves nothing');
});

test('an approving report says what the smoke and the migration prove', () => {
  const contract = { criteria: [command('RG-build'), command('RG-migrate'), command('RG-smoke')] };
  const report = (verdict, text) => `---\nverdict: ${verdict}\n---\n${text}\n`;
  assert.deepEqual(unreadProofs(contract, report('pass', 'all green')), ['RG-migrate', 'RG-smoke']);
  assert.deepEqual(unreadProofs(contract, report('pass', '- `rg-smoke` drives the purchase\n- RG-migrate runs up and down')), []);
  assert.deepEqual(unreadProofs(contract, report('fail', 'nothing')), [], 'a refusal goes back to DEV first');
});
