'use strict';

// The vague-qualifier lint flagged criteria whose "qualifier" is a domain term
// — a friendly URL, the Acceptable Use Policy, /etc/hosts, the Easy
// difficulty, a "Nome amigável" field, a password rule that names the message
// shown — and verify:artifact --strict turned that hint into a blocking
// failure. It is a reviewer's hint, kept out of --strict like the size
// advisory, and the terms stay silent while real judgments still warn.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzePrd } = require('../src/lib/prd-lint');
const { runVerifyArtifact } = require('../src/commands/verify-artifact');

const HEAD = `---
feature: orders
prototype: null
prototype_status: none
prototype_feature: null
---

# PRD — Orders

## Feature Capability Map

| CAP | Promised outcome | Actor / trigger | Scope decision | Rationale |
|---|---|---|---|---|
| CAP-orders-create | User records an order and sees it listed | User submits the order form | required | Core promise |

## Current System Fit

| CAP | Existing behavior / evidence | Fit decision | Required product delta |
|---|---|---|---|
| CAP-orders-create | \`src/app.js\` exposes the entry point; no order route registered | new | Add the order route and persistence |

## Acceptance Criteria

| AC | CAP | Observable behavior | Evidence |
|---|---|---|---|
`;

const prdWith = (rows) => `${HEAD}${rows.join('\n')}\n`;
const vagueLine = (prd) => analyzePrd({ prd, briefing: '' }).warnings.find((w) => /judge instead of observe/.test(w)) || null;

test('domain terms that look like qualifiers stay silent', () => {
  const terms = [
    '| AC-01 | CAP-orders-create | A página do pedido abre numa URL amigável com o slug do nome do cliente | teste e2e |',
    '| AC-02 | CAP-orders-create | O cadastro recusa a senha que não for robusta e mostra "Use maiúscula, minúscula e símbolo" | teste de integração |',
    '| AC-03 | CAP-orders-create | The signup form cannot be submitted until the Acceptable Use Policy box is ticked | e2e test |',
    '| AC-04 | CAP-orders-create | The installer writes the host entry to /etc/hosts and prints the host it added | integration test |',
    '| AC-05 | CAP-orders-create | Selecting the Easy difficulty hides the countdown timer from the board | e2e test |',
    '| AC-06 | CAP-orders-create | O campo "Nome amigável" aparece na lista de dispositivos em vez do endereço MAC | teste e2e |'
  ];
  for (const row of terms) assert.equal(vagueLine(prdWith([row])), null, row);
});

test('real judgments still warn — at the start of a sentence, beside a quoted label, in a path-free criterion', () => {
  const judged = [
    ['| AC-01 | CAP-orders-create | The order list refreshes quickly after the form is submitted | e2e test |', 'quickly'],
    ['| AC-02 | CAP-orders-create | O cancelamento é validado corretamente pelo sistema | teste de integração |', 'corretamente'],
    ['| AC-03 | CAP-orders-create | The "Save" button stores the order correctly | e2e test |', 'correctly'],
    ['| AC-04 | CAP-orders-create | Saves the order. Easily found in the list afterwards by the user | e2e test |', 'Easily'],
    ['| AC-05 | CAP-orders-create | A tela de confirmação é intuitiva para o usuário | teste manual |', 'intuitiva'],
    ['| AC-06 | CAP-orders-create | Lists the orders, the filters, the totals, etc | e2e test |', 'etc']
  ];
  for (const [row, word] of judged) {
    const line = vagueLine(prdWith([row]));
    assert.ok(line, row);
    assert.match(line, new RegExp(`"${word}"`), line);
  }
});

// A second QA pass found the first pass's exemptions too wide: a shown message
// cleared the whole row, any slash beside the word made it a path, any
// capitalized word mid-sentence a name, and a criterion wholly in quotes
// vanished. Both lists side by side: what must warn again, and what the first
// pass freed and stays quiet.
test('the exemptions free only what they name: judgments warn again beside the cases kept quiet', () => {
  const warnAgain = [
    ['| AC-01 | CAP-orders-create | The order page loads quickly and shows "Order saved" | e2e test |', 'quickly'],
    ['| AC-01 | CAP-orders-create | O sistema processa o pedido corretamente e exibe a mensagem "Pedido salvo" | teste e2e |', 'corretamente'],
    ['| AC-01 | CAP-orders-create | The API returns the list efficiently via `GET /orders` | integration test |', 'efficiently'],
    ['| AC-01 | CAP-orders-create | "The checkout is intuitive and easy to complete" | manual test |', 'intuitive'],
    ['| AC-01 | CAP-orders-create | The checkout flow is easy/intuitive for a first-time buyer | manual test |', 'easy'],
    ['| AC-01 | CAP-orders-create | The order must be saved Correctly by the backend service | e2e test |', 'Correctly'],
    ['| AC-01 | CAP-orders-create | - Easily found in the list afterwards by the user | e2e test |', 'Easily'],
    ['| AC-01 | CAP-orders-create | The confirmation screen is Intuitive for a first-time buyer | manual test |', 'Intuitive']
  ];
  const keptQuiet = [
    '| AC-01 | CAP-orders-create | O cadastro recusa a senha que não for robusta e mostra "Use maiúscula, minúscula e símbolo" | teste de integração |',
    '| AC-01 | CAP-orders-create | The signup form cannot be submitted until the Acceptable Use Policy box is ticked | e2e test |',
    '| AC-01 | CAP-orders-create | Selecting the Easy difficulty hides the countdown timer from the board | e2e test |',
    '| AC-01 | CAP-orders-create | The installer writes the host entry to /etc/hosts and prints the host it added | integration test |',
    '| AC-01 | CAP-orders-create | The exporter writes the report to reports/robust.csv and names the file | integration test |',
    '| AC-01 | CAP-orders-create | O campo "Nome amigável" aparece na lista de dispositivos em vez do endereço MAC | teste e2e |',
    '| AC-01 | CAP-orders-create | A página do pedido abre numa URL amigável com o slug do nome do cliente | teste e2e |'
  ];
  for (const [row, word] of warnAgain) {
    const line = vagueLine(prdWith([row]));
    assert.ok(line, `must warn: ${row}`);
    assert.match(line, new RegExp(`"${word}"`), line);
  }
  for (const row of keptQuiet) assert.equal(vagueLine(prdWith([row])), null, `must stay quiet: ${row}`);
});

test('under --strict the vague-qualifier hint stays a warning; a real defect still blocks', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-prd-lint-strict-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), '// entry\n');
  const prdFile = path.join(dir, '.aioson', 'context', 'prd-orders.md');
  const run = (strict) => runVerifyArtifact({ args: [dir], options: { kind: 'prd', slug: 'orders', json: true, strict, suppressExitCode: true }, logger: { log() {}, error() {} } });

  fs.writeFileSync(prdFile, prdWith(['| AC-01 | CAP-orders-create | The order list refreshes quickly after the form is submitted | e2e test |']));
  for (const strict of [false, true]) {
    const result = await run(strict);
    assert.equal(result.blocking, false, `strict=${strict}`);
    assert.deepEqual(result.issues, []);
    assert.equal(result.warnings.filter((w) => /judge instead of observe/.test(w)).length, 1, result.warnings.join('\n'));
  }

  // Another warning (evidence with no verification mechanism) is still promoted.
  fs.writeFileSync(prdFile, prdWith(['| AC-01 | CAP-orders-create | The order list shows the new order at the top of the list | the person looks at it |']));
  const strict = await run(true);
  assert.equal(strict.blocking, true);
  assert.ok(strict.issues.some((issue) => /no verification mechanism/.test(issue)), strict.issues.join('\n'));
});
