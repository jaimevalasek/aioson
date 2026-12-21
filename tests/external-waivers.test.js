'use strict';

// A check nobody can run here held a delivery open for good. The owner may set
// it aside, for good or to be tried again; these hold that a waiver releases
// exactly that check, never claims a pass, and never hides a failure.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runFeatureClosure } = require('../src/commands/feature-closure');
const { approvalBlocker, validationReview, waivedCriteria } = require('../src/lib/external-checks');
const { auditAcceptanceCriteriaTests } = require('../src/lib/ac-test-audit');
const { qaGuidance } = require('../src/lib/delivery-lifecycle');
const { toolReadiness } = require('../src/lib/tool-readiness');
const { listObservations } = require('../src/lib/observations');
const { normalizeError } = require('../src/agent-execution/adapters/base');

const checks = [
  { id: 'live-host', ac: 'AC-demo-01', reason: 'The login of this CLI was revoked', steps: 'Ask the CLI for a new app and open it', expected: 'The app is created and opens', requires: ['codex'] },
  { id: 'mac-screen', ac: 'AC-demo-02', reason: 'Nobody here has that machine', steps: 'Open the panel on a Mac', expected: 'The panel does not cover the app' }
];
const CHECK_HEADER = {
  short: '| Check | AC | Result | Evidence |\n|---|---|---|---|',
  full: '| Check | AC | Result | Evidence | Steps | Expected |\n|---|---|---|---|---|---|'
};
const qaReport = ({ verdict = 'pass', first = 'WAIVED', second = 'PASS', rows = [] } = {}) => `---
feature: demo
verdict: ${verdict}
safe_to_test: true
blocking_findings: 0
local_evidence: Everything that runs here was run and passed
---

## CAP/AC evidence table
| CAP | AC | Result | Evidence |
|---|---|---|---|
| CAP-demo-01 | AC-demo-01 | ${first} | Set aside by the owner, the login is revoked |
| CAP-demo-01 | AC-demo-02 | ${second} | Panel opened and measured on the real app |

## External checks
${CHECK_HEADER[rows.some(row => row.split('|').length > 6) ? 'full' : 'short']}
${rows.join('\n')}
`;

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-waivers-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const ctx = path.join(root, '.aioson', 'context');
  await fs.mkdir(path.join(ctx, 'features', 'demo'), { recursive: true });
  const write = (name, data) => fs.writeFile(path.join(ctx, name), typeof data === 'string' ? data : JSON.stringify(data));
  await write('prd-demo.md', '# Demo\n\n## Acceptance Criteria\n| AC | CAP | Observable behavior | Evidence |\n|---|---|---|---|\n| AC-demo-01 | CAP-demo-01 | The CLI creates the app | live run |\n| AC-demo-02 | CAP-demo-01 | The panel fits | live run |\n');
  await write('features.md', '| demo | in_progress | 2026-12-01 | — |\n');
  await write('checks.json', checks);
  const closure = (options, feature = 'demo') => runFeatureClosure({ args: [root], options: { ...(feature ? { feature } : {}), json: true, ...options }, logger: { log() {} } });
  const recorded = await closure({ defer: '.aioson/context/checks.json' });
  assert.equal(recorded.ok, true, recorded.error);
  return { root, write, closure };
}
const decision = { as: 'recheck', reason: 'the account is gone for now', by: 'owner' };

test('a waiver needs the owner, a reason, a mode and an open check, and records nothing otherwise', async t => {
  const { closure } = await project(t);
  for (const [options, message] of [
    [{ waive: 'live-host', as: 'skip', reason: 'no account' }, /--by=<text> is required/],
    [{ waive: 'live-host', as: 'skip', by: 'owner' }, /--reason=<text> is required/],
    [{ waive: 'live-host', reason: 'no account', by: 'owner' }, /--as=skip .* --as=recheck/],
    [{ ...decision, waive: 'typo' }, /No open external check named typo\. Open: live-host, mac-screen/],
    [{ ...decision, waive: true }, /No open external check named true/]
  ]) {
    const refused = await closure(options);
    assert.equal(refused.ok, false);
    assert.match(refused.error, message);
  }
  assert.equal((await closure({ checks: true })).waived, undefined);
});

test('the waived check leaves the delivery, its AC stays unproven, and the other check still blocks', async t => {
  const { root, write, closure } = await project(t);
  const waived = await closure({ ...decision, waive: 'live-host' });
  assert.deepEqual(waived.remaining, ['mac-screen']);
  assert.match(waived.next, /other checks still hold the delivery/);
  assert.deepEqual([...await waivedCriteria(root, 'demo')], ['AC-DEMO-01']);

  const mac = '| mac-screen | AC-demo-02 | PASS | Measured on a borrowed Mac |';
  assert.match(await approvalBlocker(root, 'demo', qaReport()), /Missing QA evidence in External checks: mac-screen/);
  assert.equal(await approvalBlocker(root, 'demo', qaReport({ rows: [mac] })), null);
  assert.equal(await approvalBlocker(root, 'demo', qaReport({ rows: [mac, '| live-host | AC-demo-01 | WAIVED | Owner set it aside |'] })), null);
  assert.equal(await approvalBlocker(root, 'demo', qaReport({ rows: [mac, '| live-host | AC-demo-01 | PENDING | The row it had before |'] })), null);
  assert.match(await approvalBlocker(root, 'demo', qaReport({ rows: [mac, '| live-host | AC-demo-01 | FAIL | It ran and broke |'] })), /live-host \(waived, but its row says it failed\)/);

  await write('qa-report-demo.md', qaReport({ rows: [mac] }));
  const audit = await auditAcceptanceCriteriaTests(root, 'demo', { requireCriteria: true, acceptQaEvidence: true });
  assert.equal(audit.items.find(item => item.ac.toUpperCase() === 'AC-DEMO-01').status, 'deferred');
});

test('a handoff with another check pending accepts the waived AC and never lists it as verified', async t => {
  const { root, closure } = await project(t);
  await closure({ ...decision, waive: 'live-host' });
  const pending = '| mac-screen | AC-demo-02 | PENDING | Nobody here has that machine | Open the panel on a Mac | The panel does not cover the app |';
  const waiting = options => qaReport({ verdict: 'awaiting_validation', second: 'PENDING', rows: [pending], ...options });
  const review = await validationReview(root, 'demo', waiting());
  assert.deepEqual(review.verified, []);
  assert.deepEqual(review.pending.map(item => item.id), ['mac-screen']);
  await assert.rejects(validationReview(root, 'demo', waiting({ first: 'FAIL' })), /Unresolved QA finding: AC-DEMO-01/);
  await closure({ unwaive: 'live-host' });
  await assert.rejects(validationReview(root, 'demo', waiting()), /Missing QA evidence in External checks: live-host/);
});

test('a check that ran and failed is a defect: it cannot be waived', async t => {
  const { write, closure } = await project(t);
  await write('qa-report-demo.md', qaReport({ rows: ['| live-host | AC-demo-01 | FAIL | The app never opened |'] }));
  const refused = await closure({ ...decision, waive: 'all' });
  assert.match(refused.error, /QA ran and FAILED live-host/);
});

test('a check that ran is a defect however its row words the failure', async t => {
  const { write, closure } = await project(t);
  for (const [id, result] of [['live-host', 'FAIL (exit 1)'], ['live-host', '❌ FAIL'], ['live-host', 'FALLÓ'], ['live-host', 'Reprovado'], ['**`live-host`**', 'FAIL']]) {
    await write('qa-report-demo.md', qaReport({ rows: [`| ${id} | AC-demo-01 | ${result} | The app never opened |`] }));
    assert.match((await closure({ ...decision, waive: 'live-host' })).error, /QA ran and FAILED live-host/, `${id} ${result}`);
  }
  await write('qa-report-demo.md', qaReport({ rows: ['| live-host | AC-demo-01 | Pendente | Nobody has the login |'] }));
  assert.equal((await closure({ ...decision, waive: 'live-host' })).ok, true);
});

test('a check tried again in its own feature and failed is owed again', async t => {
  const { root, write, closure } = await project(t);
  await closure({ ...decision, waive: 'live-host' });
  const failed = await closure({ retest: 'demo/live-host', result: 'fail', evidence: 'The CLI answered but created nothing.' }, null);
  assert.match(failed.next, /demo owes live-host again/);
  assert.deepEqual([...await waivedCriteria(root, 'demo')], []);
  assert.deepEqual((await closure({ checks: true })).checks.map(item => item.id), ['live-host', 'mac-screen']);
  await write('qa-report-demo.md', qaReport({ rows: ['| live-host | AC-demo-01 | FAIL | Created nothing |'] }));
  assert.match((await closure({ ...decision, waive: 'live-host' })).error, /QA ran and FAILED live-host/);
});

test('a check of an orchestrated run takes its criterion from the report, and is refused without one', async t => {
  const { root, write, closure } = await project(t);
  await write('execution-state-demo.json', { findings: [{ unit: 'save', check: 'verification_deferred', message: 'npm test could not run here' }], units: {} });
  const id = (await closure({ checks: true })).checks.find(item => item.id.startsWith('run-')).id;
  assert.match((await closure({ ...decision, waive: id })).error, /name\(s\) no acceptance criterion.*Give each a row in External checks/);
  await write('qa-report-demo.md', qaReport({ rows: [`| ${id} | AC-demo-02 | PENDING | No login on this machine |`] }));
  assert.equal((await closure({ ...decision, waive: id })).waived[0].ac, 'AC-DEMO-02');
  await closure({ ...decision, waive: 'mac-screen' });
  assert.deepEqual([...await waivedCriteria(root, 'demo')], ['AC-DEMO-02']);
});

test('a waived check cannot be recorded again under its id, and a test the PRD named is still owed', async t => {
  const { root, write, closure } = await project(t);
  await closure({ ...decision, waive: 'live-host' });
  assert.match((await closure({ defer: '.aioson/context/checks.json' })).error, /live-host was set aside by the owner.*--unwaive=live-host/);
  const status = async evidence => {
    await write('prd-demo.md', `# Demo\n\n## Acceptance Criteria\n| AC | CAP | Observable behavior | Evidence |\n|---|---|---|---|\n| AC-demo-01 | CAP-demo-01 | The CLI creates the app | ${evidence} |\n| AC-demo-02 | CAP-demo-01 | The panel fits | live run |\n`);
    return (await auditAcceptanceCriteriaTests(root, 'demo', { requireCriteria: true, acceptQaEvidence: true })).items[0].status;
  };
  assert.equal(await status('integration test tests/create.test.js and a live run'), 'missing');
  assert.equal(await status('live check with the real CLI'), 'deferred');
});

test('a recheck is offered to later features, a skip is not, and its result is filed once', async t => {
  const { root, closure } = await project(t);
  const both = await closure({ ...decision, waive: 'live-host' });
  assert.equal(both.waived[0].mode, 'recheck');
  const last = await closure({ waive: 'all', as: 'skip', reason: 'no Mac in sight', by: 'owner' });
  assert.deepEqual(last.remaining, []);
  assert.match(last.next, /No external check is open/);

  const later = await closure({ checks: true }, 'another-feature');
  assert.deepEqual(later.rechecks.map(item => item.retest), ['demo/live-host']);
  assert.equal(later.rechecks[0].requires[0].tool, 'codex');
  assert.match(await qaGuidance(root, 'another-feature'), /1 check\(s\) the owner asked to try again: demo\/live-host/);

  assert.match((await closure({ retest: 'demo/mac-screen', result: 'pass', evidence: 'seen' }, null)).error, /Waiting: demo\/live-host/);
  assert.match((await closure({ retest: 'demo/live-host', result: 'maybe', evidence: 'seen' }, null)).error, /--result=pass or --result=fail/);
  const failed = await closure({ retest: 'demo/live-host', result: 'fail', evidence: 'The CLI answered but created nothing.' }, null);
  assert.match(failed.observation, /^OBS-/);
  const { items } = await listObservations(root, {});
  assert.match(items[0].summary, /Check live-host \(AC-DEMO-01\), set aside in demo, was tried again and fails/);
  assert.equal((await closure({ checks: true }, 'another-feature')).rechecks, undefined);
});

test('evidence written in Portuguese is evidence, and a refusal says what is wrong with the text', async t => {
  const { root, closure } = await project(t);
  await closure({ ...decision, waive: 'live-host' });
  const pending = '| mac-screen | AC-demo-02 | PENDING | Nobody here has that machine | Open the panel on a Mac | The panel does not cover the app |';
  const waiting = text => qaReport({ verdict: 'awaiting_validation', second: 'PENDING', rows: [pending] }).replace('Panel opened and measured on the real app', text);
  assert.equal((await validationReview(root, 'demo', waiting('todo trecho da tela está no texto copiado'))).pending.length, 1);
  await assert.rejects(validationReview(root, 'demo', waiting('TODO: provar no app')), /AC-DEMO-02 \(its text still carries a TODO\/TBD marker\)/);
  await assert.rejects(validationReview(root, 'demo', waiting('ok')), /AC-DEMO-02 \(its text is shorter than 10 characters\)/);
});

test('readiness reads the answer on file, forgets it after a day and names the probe', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-readiness-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'signatures.json');
  const env = { AIOSON_HOST_SIGNATURES: file };
  const now = Date.parse('2026-12-21T12:00:00Z');
  const entry = (host, status, reason, hours) => [`${host}|configured-default|`, { host, model: 'configured-default', status, reason, checked_at: new Date(now - hours * 3600000).toISOString(), expires_at: new Date(now + 3600000).toISOString() }];
  await fs.writeFile(file, JSON.stringify({ version: 1, signatures: Object.fromEntries([entry('codex', 'invalid', 'auth', 2), entry('opencode', 'valid', null, 3), entry('claude', 'invalid', 'capacity', 30)]) }));
  const [codex, opencode, claude, other] = await toolReadiness(['codex', 'opencode', 'claude', 'stripe'], { env, now });
  assert.equal(codex.state, 'unavailable');
  assert.equal(codex.reason, 'auth');
  assert.match(codex.probe, /^aioson host:signature \. --host=codex --unattended-probe=false/);
  assert.deepEqual([opencode.state, opencode.probe], ['ready', undefined]);
  assert.equal(claude.state, 'unknown', 'a refusal is worth one more try the next day');
  assert.deepEqual(other, { tool: 'stripe', state: 'unknown' });
});

test('a login that ended is an auth failure even when the host also complains about the model', () => {
  const text = 'ERROR auth::manager: Failed to refresh token: access token could not be refreshed because your refresh token was revoked. Please log out and sign in again.\nERROR models_manager: model list is invalid';
  assert.equal(normalizeError(new Error(text)), 'auth');
  assert.equal(normalizeError(new Error('The model gpt-x is invalid for this account')), 'invalid_model');
});
