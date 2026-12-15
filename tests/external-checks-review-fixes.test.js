'use strict';

// The external-check reader is shared by Gate D, preflight, the QA handoff and
// feature:close: what it refuses blocks a delivery. These hold the false
// blocks it must not raise, next to the blocks it must keep.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { approvalBlocker, mergeChecks, externalChecks, validationReview } = require('../src/lib/external-checks');

const check = { id: 'server', ac: 'AC-demo-01', reason: 'Servidor indisponivel agora', steps: 'Gravar o valor no servidor e abrir de novo', expected: 'O valor salvo aparece novamente' };
const pass = '---\nfeature: demo\nverdict: pass\n---\n\n## CAP/AC evidence table\n| CAP | AC | Result | Evidence |\n|---|---|---|---|\n| CAP-demo-01 | AC-demo-01 | PASS | Valor salvo e lido no app local |\n';
const checksTable = rows => '\n## External checks\n| Check | AC | Result | Evidence |\n|---|---|---|---|\n' + rows.join('\n') + '\n';

async function project(t, { acCaps = 'CAP-demo-01' } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-external-checks-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const ctx = path.join(root, '.aioson', 'context');
  await fs.mkdir(path.join(ctx, 'features', 'demo'), { recursive: true });
  const write = (name, data) => fs.writeFile(path.join(ctx, name), typeof data === 'string' ? data : JSON.stringify(data));
  const read = async name => JSON.parse(await fs.readFile(path.join(ctx, name), 'utf8'));
  await write('prd-demo.md', `# Demo\n\n## Acceptance Criteria\n| AC | CAP | Observable behavior | Evidence |\n|---|---|---|---|\n| AC-demo-01 | ${acCaps} | Saved result appears | integration test |\n`);
  return { root, write, read };
}

test('with no recorded check, prose, an empty table, a placeholder row or another section never blocks approval', async t => {
  const { root } = await project(t);
  for (const tail of [
    '\n## External checks\n\nNone — no external checks were recorded for this feature.\n',
    checksTable([]),
    checksTable(['| — | — | — | — |']),
    checksTable(['| None | N/A | N/A | Nothing needed an external environment |']),
    '\n## External checks and integrations\n| Service | Status | Note | Evidence |\n|---|---|---|---|\n| Stripe | OK | sandbox | Charge created in sandbox |\n',
    '\n## External checks\n| Service | Status | Note | Evidence |\n|---|---|---|---|\n| Stripe | OK | sandbox | Charge created in sandbox |\n',
    '\n## External checks\n| Check | AC | Result | Evidence |\n|---|---|---|---|\n| a | b |\n'
  ]) {
    assert.equal(await approvalBlocker(root, 'demo', pass + tail), null, tail);
  }
});

test('the canonical table still blocks a pending row, and a malformed table blocks while recorded checks need it', async t => {
  const { root, write } = await project(t);
  assert.match(await approvalBlocker(root, 'demo', pass + checksTable(['| extra | AC-demo-01 | PENDING | Servidor ainda fora do ar |'])), /Unverified external check: extra/);
  await write('features/demo/external-checks.json', [check]);
  assert.match(await approvalBlocker(root, 'demo', pass + '\n## External checks\n\nNone.\n'), /Missing QA evidence in External checks: server \(AC-demo-01: Servidor indisponivel agora\)/);
  assert.match(await approvalBlocker(root, 'demo', pass + '\n## External checks\n| Check | AC | Result | Evidence |\n|---|---|---|---|\n| server | AC-demo-01 |\n'), /Invalid table: External checks/);
  assert.equal(await approvalBlocker(root, 'demo', pass + checksTable(['| server | AC-demo-01 | PASS | Valor lido no servidor remoto |'])), null);
  // "External checks and integrations" is not where QA accounts for a recorded check.
  assert.match(await approvalBlocker(root, 'demo', pass + '\n## External checks and integrations\n| Check | AC | Result | Evidence |\n|---|---|---|---|\n| server | AC-demo-01 | PASS | Valor lido no servidor remoto |\n'), /Missing QA evidence/);
});

test('re-sending an unchanged check in a later phase or through feature:closure is idempotent', async t => {
  const { root, write } = await project(t);
  await write('check.json', [check]);
  const first = await mergeChecks(root, 'demo', '.aioson/context/check.json', 1);
  await write('features/demo/external-checks.json', first.checks);
  for (const phase of [2, null]) {
    const again = await mergeChecks(root, 'demo', '.aioson/context/check.json', phase);
    assert.deepEqual(again.checks, first.checks);
  }
  assert.equal(first.checks[0].phase, 1);
});

test('a corrected check replaces the recorded one and keeps it in history, until it was handed off for validation', async t => {
  const { root, write } = await project(t);
  await write('check.json', [check]);
  await write('features/demo/external-checks.json', (await mergeChecks(root, 'demo', '.aioson/context/check.json', 1)).checks);
  await write('fix.json', [{ ...check, steps: 'Gravar o valor no servidor remoto e recarregar a pagina' }]);
  const corrected = await mergeChecks(root, 'demo', '.aioson/context/fix.json', 2);
  assert.equal(corrected.checks.length, 1);
  assert.equal(corrected.checks[0].steps, 'Gravar o valor no servidor remoto e recarregar a pagina');
  assert.equal(corrected.checks[0].phase, 2);
  assert.equal(corrected.checks[0].history[0].steps, check.steps);
  assert.equal(corrected.checks[0].history[0].phase, 1);
  await write('dupes.json', [check, { ...check, reason: 'Outra razao qualquer aqui' }]);
  await assert.rejects(mergeChecks(root, 'demo', '.aioson/context/dupes.json', 3), /Duplicate external check in one input: server/);
  await write('features/demo/validation.json', { pending: [{ id: 'server', ac: 'AC-DEMO-01' }] });
  await assert.rejects(mergeChecks(root, 'demo', '.aioson/context/fix.json', 3), /already handed off for validation; record the corrected check under a new id/);
});

test('checks the runner routed to integration are not owner checks; an owner check is named by what it is', async t => {
  const { root, write } = await project(t);
  await write('execution-state-demo.json', { status: 'completed', findings: [
    { check: 'verification_deferred', severity: 'medium', unit: 'save', stage: 'dev', to: 'integration', paths: ['demo.js'], message: 'npm test could not run inside the sandbox' }
  ], units: {
    save: { dev: { status: 'passed', verdict: 'BLOCKED', deferred_verification: [{ kind: 'verification_not_run', text: 'npm test could not run inside the sandbox' }],
      findings: [{ kind: 'verification_not_run', severity: 'high', text: 'npm test could not run inside the sandbox' }] } }
  } });
  assert.deepEqual(await externalChecks(root, 'demo'), []);
  assert.equal(await approvalBlocker(root, 'demo', pass), null);
  await write('execution-state-demo.json', { status: 'completed', findings: [
    { check: 'manual_verification_deferred', severity: 'medium', unit: 'save', stage: 'qa', to: 'owner', checks: ['Open the desktop app and confirm the tray icon'], message: 'handed to the owner' }
  ] });
  const queue = await externalChecks(root, 'demo');
  assert.equal(queue.length, 1);
  const blocker = await approvalBlocker(root, 'demo', pass);
  assert.ok(blocker.includes(queue[0].id + ' (save: Open the desktop app and confirm the tray icon)'), blocker);
});

test('a truncated run ledger is named, and blocks approval instead of passing it', async t => {
  const { root, write } = await project(t);
  await write('execution-state-demo.json', '{"status":"running","findings":[');
  await assert.rejects(externalChecks(root, 'demo'), /Unreadable \.aioson\/context\/execution-state-demo\.json/);
  assert.match(await approvalBlocker(root, 'demo', pass), /Unreadable \.aioson\/context\/execution-state-demo\.json/);
});

test('one evidence row per capability of the same AC is accepted; the AC passes only when every row passes', async t => {
  const { root, write } = await project(t, { acCaps: 'CAP-demo-01, CAP-demo-02' });
  await write('features/demo/external-checks.json', [{ ...check, ac: 'AC-DEMO-01' }]);
  const head = '---\nfeature: demo\nverdict: awaiting_validation\nsafe_to_test: true\nblocking_findings: 0\nlocal_evidence: Salvei e li o valor no aplicativo local\n---\n\n## CAP/AC evidence table\n| CAP | AC | Result | Evidence |\n|---|---|---|---|\n';
  const external = checksTable(['| server | AC-demo-01 | PENDING | Servidor indisponivel agora |']);
  const twoRows = head + '| CAP-demo-01 | AC-demo-01 | PENDING | A gravacao local funciona, falta o servidor |\n| CAP-demo-02 | AC-demo-01 | PENDING | A releitura local funciona, falta o servidor |\n' + external;
  const review = await validationReview(root, 'demo', twoRows);
  assert.deepEqual(review.pending.map(item => item.id), ['server']);
  assert.deepEqual(review.verified, []);
  const contradicted = twoRows.replace('| CAP-demo-02 | AC-demo-01 | PENDING |', '| CAP-demo-02 | AC-demo-01 | FAIL |');
  await assert.rejects(validationReview(root, 'demo', contradicted), /Unresolved QA finding: AC-DEMO-01/);
  const undeclared = twoRows.replace('| CAP-demo-02 | AC-demo-01 |', '| CAP-demo-02 | AC-demo-09 |');
  await assert.rejects(validationReview(root, 'demo', undeclared), /Missing or contradictory evidence: AC-DEMO-09/);
});
