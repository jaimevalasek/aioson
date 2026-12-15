'use strict';

// A hand-edited closure policy or a run ledger cut short must not stop the QA
// activation or the end of a DEV phase, and must never read as authorization.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { qaGuidance } = require('../src/lib/delivery-lifecycle');
const { runPhaseNext } = require('../src/commands/phase-next');

const PLAN = '---\nfeature: demo\n---\n\n# Plan\n\n## Phase 1 - Storage\n\nSave.\n\n## Phase 2 - Readback\n\nRead.\n';

async function project(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-qa-guidance-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const ctx = path.join(root, '.aioson', 'context');
  await fs.mkdir(path.join(ctx, 'features', 'demo'), { recursive: true });
  const write = (name, data) => fs.writeFile(path.join(root, name), data);
  await write('.aioson/context/project.context.md', '---\nproject_name: "demo"\nclassification: "SMALL"\n---\n\n# Project Context\n');
  await write('.aioson/context/prd-demo.md', '# Demo\n\n## Acceptance Criteria\n| AC | CAP | Observable behavior | Evidence |\n|---|---|---|---|\n| AC-demo-01 | CAP-demo-01 | Saved result appears | integration test |\n');
  await write('.aioson/context/implementation-plan-demo.md', PLAN);
  return { root, write };
}

test('QA guidance names an unreadable policy and ledger instead of throwing, and never reads them as authorization', async t => {
  const { root, write } = await project(t);
  await write('.aioson/closure-policy.json', JSON.stringify({ schema_version: 1, enabled: true, auto_close: true, allow_secondary_ac_deferral: false }));
  await write('.aioson/context/execution-state-demo.json', '{"status":"running","findings":[');
  const guidance = await qaGuidance(root, 'demo');
  assert.match(guidance, /Closure policy unreadable \(Invalid closure policy\): minor followups and auto-close are NOT authorized/);
  assert.doesNotMatch(guidance, /Auto-close authorized: true/);
  assert.match(guidance, /External checks could not be read \(Unreadable \.aioson\/context\/execution-state-demo\.json/);
  assert.match(guidance, /never approve while it fails/);
});

test('QA guidance keeps its normal lines when every file reads', async t => {
  const { root, write } = await project(t);
  await write('.aioson/closure-policy.json', JSON.stringify({ schema_version: 1, enabled: true, auto_close: true, allow_secondary_ac_deferral: false, authorized_by: 'owner' }));
  await write('.aioson/context/features/demo/external-checks.json', JSON.stringify([{ id: 'server', ac: 'AC-DEMO-01', reason: 'Servidor indisponivel agora', steps: 'Gravar e abrir de novo no servidor', expected: 'O valor salvo aparece novamente' }]));
  const guidance = await qaGuidance(root, 'demo');
  assert.match(guidance, /Minor followups authorized: true\. Auto-close authorized: true/);
  assert.match(guidance, /Remaining DEV corrections: \d+\/\d+/);
  assert.match(guidance, /1 external check\(s\)/);
});

test('phase:next ends the phase with a warning when the check queue cannot be read, and refuses a deferral it cannot record', async t => {
  const { root, write } = await project(t);
  const env = { ...process.env };
  for (const name of ['AIOSON_LIVE_SESSION_KEY', 'AIOSON_LIVE_SESSION', 'AIOSON_PLAY']) delete env[name];
  const logger = { log() {}, error() {} };
  const run = options => runPhaseNext({ args: [root], options: { feature: 'demo', finished: '1', note: 'none', json: true, ...options }, logger, env });
  await write('.aioson/context/execution-state-demo.json', '{"status":"running","findings":[');
  const ended = await run({});
  assert.equal(ended.ok, true);
  assert.equal(ended.next_phase, 2);
  assert.ok(ended.warnings.some(line => /External checks could not be listed \(Unreadable/.test(line)), JSON.stringify(ended.warnings));
  await write('bad.json', JSON.stringify([{ id: 'server', ac: 'AC-demo-99', reason: 'x', steps: 'y', expected: 'z' }]));
  const refused = await run({ defer: 'bad.json' });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'external_checks_invalid');
});
