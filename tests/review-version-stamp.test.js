'use strict';

// `aioson update` raises the aioson_version line of project.context.md, and
// every review is bound to that file. One update made each passed review
// stale and sent an in-progress feature back to Sheldon.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { prepareReview, checkReview, reviewStatus, reportHashFor } = require('../src/review-intelligence/engine');
const { containsAnchor } = require('../src/review-intelligence/contracts');
const { reportRelativePath } = require('../src/review-intelligence/storage');
const { validateCurrentSheldonReview } = require('../src/lib/sheldon-review');
const { matchesExceptVersion, stampContextVersion } = require('../src/lib/context-version-stamp');
const { runProcessWithLimits } = require('../src/verification/runners');
const { completedLensChecks } = require('./helpers/feature-evidence');

const CONTEXT = '.aioson/context/project.context.md';
const PRD = '.aioson/context/prd-orders.md';

async function save(root, file, content) {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

async function reviewed(t, { version = '1.95.0', eol = '\n' } = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'review-stamp-'));
  t.after(() => fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5 }));
  await save(rootDir, CONTEXT, ['---', 'project_name: "Pedidos"', `aioson_version: "${version}"`, '---', '# Visão', ''].join(eol));
  await save(rootDir, PRD, '---\nsheldon_review: approved\n---\n## Pedidos\nAC-01 Preservar itens ao falhar.');
  const input = { rootDir, featureSlug: 'orders', agent: 'sheldon' };
  const prepared = await prepareReview(input);
  const report = {
    ...prepared.report_template, review_status: 'pass', findings: [],
    summary: 'No unresolved risks.', lens_checks: completedLensChecks(prepared, 'AC-01')
  };
  await save(rootDir, prepared.draft_path, JSON.stringify(report));
  const checked = await checkReview({ ...input, reportPath: prepared.draft_path });
  assert.equal(checked.exitCode, 0);
  return { input, prepared, checked };
}

const gate = (input) => validateCurrentSheldonReview(input.rootDir, 'orders', path.join(input.rootDir, PRD));

for (const eol of ['\n', '\r\n']) {
  test(`a version stamp keeps the passed review current and reusable (${eol === '\n' ? 'LF' : 'CRLF'})`, async (t) => {
    const { input, prepared } = await reviewed(t, { eol });
    for (const version of ['1.95.1', '1.100.0', '2.0.0']) {
      assert.equal((await stampContextVersion(input.rootDir, version)).changed, true);
      assert.equal((await gate(input)).ok, true, version);
      assert.equal((await reviewStatus(input)).agents[0].review_status, 'pass');
      const again = await prepareReview(input);
      assert.equal(again.terminal, true, 'the same PASS is reused, no second packet is written');
      assert.equal(again.packet.packet_id, prepared.packet.packet_id);
    }
    assert.equal((await fs.readdir(path.join(input.rootDir, path.dirname(prepared.packet_path)))).length, 1);
  });
}

test('any other change to the project context still makes the review stale, and the gate says stale', async (t) => {
  const { input } = await reviewed(t);
  const file = path.join(input.rootDir, CONTEXT);
  await stampContextVersion(input.rootDir, '1.95.1');
  const stamped = await fs.readFile(file, 'utf8');
  for (const changed of [stamped + 'x', stamped.replace('Pedidos', 'Pedidas'), stamped.replace('"1.95.1"', '1.95.1'), stamped.replace(/aioson_version.*\n/, '')]) {
    await fs.writeFile(file, changed);
    assert.equal((await gate(input)).reason, 'sheldon_review_stale');
    assert.deepEqual((await reviewStatus(input)).stale_agents, ['sheldon']);
  }
  await fs.writeFile(file, stamped);
  assert.equal((await gate(input)).ok, true);
  const fresh = { ...input, agent: 'product' };
  await prepareReview(fresh);
  await fs.writeFile(path.join(input.rootDir, PRD), '---\nsheldon_review: approved\n---\nAC-02 Outro.');
  await prepareReview(fresh);
  const refused = await gate(input);
  assert.equal(refused.reason, 'sheldon_review_stale', 'also while another agent has a current packet');
});

test('only a hash proves the earlier version: a body line of the same name or a foreign record never matches', () => {
  const text = (version, body = '') => Buffer.from(`---\nname: a\naioson_version: ${version}\n---\n${body}`);
  const record = (buffer) => ({ sha256: crypto.createHash('sha256').update(buffer).digest('hex'), bytes: buffer.length });
  assert.equal(matchesExceptVersion(text('1.95.1'), record(text('1.9.12'))), true);
  assert.equal(matchesExceptVersion(text('1.95.1'), record(text('1.9.12', 'more'))), false);
  assert.equal(matchesExceptVersion(text('1.95.1', 'aioson_version: 1.1.1\n'), record(text('1.95.1', 'aioson_version: 1.1.2\n'))), false);
  assert.equal(matchesExceptVersion(Buffer.from('# no frontmatter'), record(text('1.95.0'))), false);
});

test('a stored report is confirmed on a recheck even without lens evidence, and a draft of it is not', async (t) => {
  const { input, checked } = await reviewed(t);
  const old = structuredClone(checked.report);
  delete old.lens_checks;
  delete old.review_context;
  const stored = reportRelativePath('orders', 'sheldon', old.packet_id, reportHashFor(old));
  await save(input.rootDir, stored, JSON.stringify(old, null, 2) + '\n');
  const again = await checkReview({ ...input, reportPath: stored });
  assert.equal(again.review_status, 'pass');
  assert.equal(again.created, false);
  assert.equal(again.needs_lens_checks, true);
  await save(input.rootDir, 'draft.json', JSON.stringify(old));
  await assert.rejects(checkReview({ ...input, reportPath: 'draft.json' }), { reason: 'invalid_report' });
});

test('two reports stored at the same instant are told apart by their completion time', async (t) => {
  const { input, checked } = await reviewed(t);
  const at = new Date('2026-12-01T00:00:00Z');
  const paths = [checked.report_path];
  for (let day = 2; day <= 6; day += 1) {
    const report = { ...structuredClone(checked.report), completed_at: `2099-01-0${day}T00:00:00.000Z`, summary: `Run ${day}.` };
    const stored = reportRelativePath('orders', 'sheldon', report.packet_id, reportHashFor(report));
    await save(input.rootDir, stored, JSON.stringify(report, null, 2) + '\n');
    paths.push(stored);
  }
  for (const item of paths) await fs.utimes(path.join(input.rootDir, item), at, at);
  assert.equal((await reviewStatus(input)).agents[0].completed_at, '2099-01-06T00:00:00.000Z');
});

test('a quote survives underscore emphasis, table cells and invisible characters, never a changed word', () => {
  const body = 'O _pedido urgente_ falha.\n| Operador | Exporta tudo |\nLinha\u200B inteira e user_id_key';
  for (const quote of ['O pedido urgente falha', 'Operador Exporta tudo', '| Operador | Exporta tudo |', 'Linha inteira', 'user_id_key']) {
    assert.equal(containsAnchor(body, quote), true, quote);
  }
  for (const quote of ['O pedido calmo falha', 'useridkey', 'Operador Importa tudo']) assert.equal(containsAnchor(body, quote), false, quote);
});

test('a character split between two output chunks of a reviewer arrives whole', async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
  const pending = runProcessWithLimits({ command: 'x', args: [] }, { cwd: '.', timeoutMs: 5000, maxOutputBytes: 1000, spawnImpl: () => child });
  const bytes = Buffer.from('Não cobre páginas');
  for (const byte of bytes) child.stdout.emit('data', Buffer.from([byte]));
  child.emit('close', 0, null);
  const result = await pending;
  assert.equal(result.stdout, 'Não cobre páginas');
  assert.equal(result.output_bytes, bytes.length);
});

test('a malformed aioson-models.json is named, never reported as an unavailable reviewer', async (t) => {
  const { input } = await reviewed(t);
  await save(input.rootDir, 'aioson-models.json', '{ "cross_review": ');
  await save(input.rootDir, PRD, '## Pedidos\nAC-01 Outro texto.');
  const prepared = await prepareReview(input);
  assert.deepEqual(prepared.cross_review, { status: 'skipped', reason: 'invalid_config' });
});
