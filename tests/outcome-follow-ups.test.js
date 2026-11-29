'use strict';

/**
 * Follow-ups of the outcome records:
 *   - a re-close of an archived feature reads its trail in done/{slug}/dossier/ (OBS-fa6b74);
 *   - screens given in the chat reach the delivery (briefing:attach, --pasted, screens_not_saved) (OBS-20e8f9);
 *   - what the records show reaches the person without any command (close line, review screen).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { collectFeatureSources } = require('../src/lib/retro/retro-sources');
const { attachFiles, recordPasted, readPastedImages, chatScreensMentioned } = require('../src/lib/briefing-attach');
const { detectPractices } = require('../src/lib/outcomes/practices');
const { bestInsights, closeInsightLine, waitingHint } = require('../src/lib/outcomes/insights');
const { analyze } = require('../src/lib/outcomes/report');
const { writeRecord } = require('../src/lib/outcomes/ledger');
const { finishAtClose } = require('../src/lib/outcomes/close-hook');
const { renderFeedbackPage } = require('../src/lib/outcomes/feedback-page');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function project(locale = 'pt-BR') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-outcome-fu-'));
  write(path.join(dir, '.aioson', 'context', 'project.context.md'), `---\nproject_name: "Loja Bella"\nproject_type: "web_app"\nprofile: "developer"\nframework: "Laravel"\nclassification: "SMALL"\ninteraction_language: "${locale}"\nconversation_language: "${locale}"\naioson_version: "1.84.2"\n---\n\n# Project\n`);
  return dir;
}

function cli(args, home) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home, AIOSON_PROJECT_REGISTRY: 'false' } });
}

function trail(fail, pass) {
  return [
    '---', 'feature_slug: checkout', '---', '## Agent Trail', '',
    `**${fail}** | @qa | _Agent Trail_`, '', 'QA completed. Verdict: FAIL (corrections required).', '',
    `**${pass}** | @qa | _Agent Trail_`, '', 'QA re-verification completed. Verdict: PASS.', ''
  ].join('\n');
}

function synthetic(feature, practices, firstPass) {
  return {
    schema: 1, feature, kind: 'feature', classification: 'SMALL', verdict: 'PASS',
    closed_at: '2026-11-20T12:00:00.000Z', aioson_version: '1.84.2', catalog_version: 1,
    shape: 'single-dev', autopilot: false, practices, outcome: { first_pass: firstPass, fail_cycles: firstPass ? 0 : 1 }
  };
}

function evidenceSet() {
  return [
    synthetic('a1', { visual_inputs: true }, true),
    synthetic('a2', { visual_inputs: true }, true),
    synthetic('a3', { visual_inputs: true }, true),
    synthetic('b1', { visual_inputs: false }, false),
    synthetic('b2', { visual_inputs: false }, false),
    synthetic('b3', { visual_inputs: false }, true)
  ];
}

// ── OBS-fa6b74 ────────────────────────────────────────────────────────────

test('a re-close of an archived feature mines the FAIL→PASS cycle from done/{slug}/dossier/', () => {
  const dir = project();
  write(path.join(dir, '.aioson', 'context', 'done', 'checkout', 'dossier', 'dossier.md'), trail('2026-11-20T10:00:00Z', '2026-11-21T10:00:00Z'));
  const sources = collectFeatureSources(dir, 'checkout');
  assert.equal(sources.cycles.length, 1);
  assert.ok(sources.counts.dossier_trail > 0);
});

test('the same trail active and archived is one history, not two cycles', () => {
  const dir = project();
  const text = trail('2026-11-20T10:00:00Z', '2026-11-21T10:00:00Z');
  write(path.join(dir, '.aioson', 'context', 'features', 'checkout', 'dossier.md'), text);
  write(path.join(dir, '.aioson', 'context', 'done', 'checkout', 'dossier', 'dossier.md'), text);
  assert.equal(collectFeatureSources(dir, 'checkout').cycles.length, 1);
});

// ── OBS-20e8f9 ────────────────────────────────────────────────────────────

test('attachFiles copies screens into plans/{slug}/attached/, never moves, skips repeats and refuses secrets and code', () => {
  const dir = project();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-outcome-fu-src-'));
  const screen = path.join(outside, 'Tela de Checkout (1).png');
  write(screen, 'png-bytes');
  write(path.join(outside, '.env'), 'SECRET=1');
  write(path.join(outside, 'script.js'), 'x');
  const first = attachFiles(dir, 'checkout', [screen, path.join(outside, '.env'), path.join(outside, 'script.js'), path.join(outside, 'missing.png')]);
  assert.equal(first.ok, true);
  assert.equal(first.attached.length, 1);
  assert.equal(first.attached[0].to, 'plans/checkout/attached/Tela-de-Checkout-1.png');
  assert.ok(fs.existsSync(screen), 'the original stays where it was');
  assert.deepEqual(first.skipped.map((s) => s.reason), ['blocked_type', 'unsupported_type', 'not_found']);
  const again = attachFiles(dir, 'checkout', [screen]);
  assert.deepEqual(again.skipped.map((s) => s.reason), ['already_attached']);
  assert.equal(attachFiles(dir, '../escape', [screen]).ok, false);
});

test('screens kept with the briefing (attached or counted as pasted) make visual_inputs true', async () => {
  const dir = project();
  const ctxDir = path.join(dir, '.aioson', 'context');
  write(path.join(dir, '.aioson', 'briefings', 'pedidos', 'briefings.md'), '# Briefing\n');
  let detected = await detectPractices({ targetDir: dir, ctxDir, slug: 'pedidos', kind: 'feature', prd: null, integrity: null });
  assert.equal(detected.practices.visual_inputs, false, 'screens only in the chat used to count as "no screens"');
  assert.equal(recordPasted(dir, 'pedidos', 3).ok, true);
  assert.equal(readPastedImages(dir, 'pedidos'), 3);
  detected = await detectPractices({ targetDir: dir, ctxDir, slug: 'pedidos', kind: 'feature', prd: null, integrity: null });
  assert.equal(detected.practices.visual_inputs, true);
  assert.equal(recordPasted(dir, 'pedidos', 'muitas').ok, false);
});

test('chatScreensMentioned reads only ## Sources, in pt-BR, en and with accents', () => {
  const sources = (body) => `# B\n\n## Problem\n\nO sistema mostra imagens enviadas pelo usuário.\n\n## Sources\n\n${body}\n\n## Open questions\n\n1. x\n`;
  assert.equal(chatScreensMentioned(sources('- O cliente colou 3 telas no chat.')).mentioned, true);
  assert.equal(chatScreensMentioned(sources('- Esboços anexados pela dona da loja.')).mentioned, true);
  assert.equal(chatScreensMentioned(sources('- Screenshots pasted in the chat by the owner.')).mentioned, true);
  assert.equal(chatScreensMentioned(sources('- Conversa com a dona da loja.')).mentioned, false, 'an upload feature described in ## Problem is not an input');
  assert.equal(chatScreensMentioned('# B\n\nO cliente colou 3 telas.\n').mentioned, false, 'without ## Sources nothing is read');
});

test('verify:artifact --kind=briefing warns screens_not_saved until the screens are kept', () => {
  const dir = project();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-outcome-fu-home-'));
  write(path.join(dir, '.aioson', 'briefings', 'pedidos', 'briefings.md'), '---\nslug: pedidos\ncreated_at: 2026-11-27\nupdated_at: 2026-11-27\nsource_plans: []\n---\n\n# Briefing\n\n## Context\n\nx\n\n## Sources\n\n- O cliente colou 3 telas no chat.\n\n## Open questions\n\n1. [testable] x\n');
  const before = cli(['verify:artifact', dir, '--kind=briefing', '--slug=pedidos', '--json', '--no-persist'], home);
  assert.match(before.stdout, /screens_not_saved/);
  const kept = cli(['briefing:attach', dir, '--slug=pedidos', '--pasted=3', '--json'], home);
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(JSON.parse(kept.stdout).pasted.images, 3);
  const after = cli(['verify:artifact', dir, '--kind=briefing', '--slug=pedidos', '--json', '--no-persist'], home);
  assert.doesNotMatch(after.stdout, /screens_not_saved/);
});

test('briefing:attach needs the project folder first and something to attach (exit 1)', () => {
  const dir = project();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-outcome-fu-home-'));
  const screen = path.join(dir, 'tela.png');
  write(screen, 'png');
  assert.equal(cli(['briefing:attach', screen, '--slug=pedidos', '--json'], home).status, 1);
  assert.equal(cli(['briefing:attach', dir, '--slug=pedidos', '--json'], home).status, 1);
  assert.equal(cli(['briefing:attach', dir, '--json', screen], home).status, 1);
  const ok = cli(['briefing:attach', dir, '--slug=pedidos', screen, '--json'], home);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).attached[0].to, 'plans/pedidos/attached/tela.png');
});

// ── what the records show, without any command ────────────────────────────

test('insights: strong evidence becomes lines, project first, portfolio as fallback, nothing without evidence', () => {
  const own = bestInsights('unused', { locale: 'pt-BR', records: evidenceSet(), portfolio: false });
  assert.equal(own.scope, 'project');
  assert.match(own.lines[0], /Telas ou referências em imagem na entrada: QA de primeira em 3\/3 com a prática vs 1\/3 sem/);
  const fallback = bestInsights('unused', { locale: 'en', records: [synthetic('x', {}, true)], portfolio: evidenceSet() });
  assert.equal(fallback.scope, 'portfolio');
  assert.equal(fallback.total, 1);
  const none = bestInsights('unused', { records: [synthetic('x', {}, true)], portfolio: false });
  assert.deepEqual([none.scope, none.lines], [null, []]);
  assert.equal(closeInsightLine(analyze([]), 'en'), null);
  assert.match(closeInsightLine(analyze(evidenceSet()), 'pt-BR'), /^outcome: o que mais tem funcionado neste projeto — Telas/);
  assert.match(waitingHint(2, 'pt-BR'), /2 entrega\(s\) registrada\(s\).*3 entregas com ela e 3 sem/);
});

test('the close summary carries the insight line once the records show it', async () => {
  const dir = project('en');
  for (const record of evidenceSet()) writeRecord(dir, record);
  const done = await finishAtClose({ targetDir: dir, slug: 'a1', accepted: false });
  assert.match(done.insight, /^outcome: what has worked best in this project — Screens or image references as input: first-pass QA in 3\/3/);
  const empty = project('en');
  assert.equal((await finishAtClose({ targetDir: empty, slug: 'a1', accepted: false })).insight, null);
});

test('outcome:report --insights --json is read-only and gives a surface the same lines', () => {
  const dir = project('pt-BR');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-outcome-fu-home-'));
  const empty = cli(['outcome:report', dir, '--insights', '--json'], home);
  assert.equal(empty.status, 0, empty.stderr);
  // `locale` names the language the lines are in (pt-BR or en), so a surface never guesses.
  assert.deepEqual(JSON.parse(empty.stdout), { ok: true, scope: null, total: 0, lines: [], hint: null, locale: 'pt-BR' });
  writeRecord(dir, synthetic('a1', { visual_inputs: true }, true));
  const waiting = JSON.parse(cli(['outcome:report', dir, '--insights', '--json'], home).stdout);
  assert.match(waiting.hint, /^1 entrega\(s\) registrada\(s\)/);
  for (const record of evidenceSet().slice(1)) writeRecord(dir, record);
  const shown = JSON.parse(cli(['outcome:report', dir, '--insights', '--json', '--locale=en'], home).stdout);
  assert.equal(shown.scope, 'project');
  assert.match(shown.lines[0], /^Screens or image references as input: first-pass QA in 3\/3/);
  assert.equal(shown.hint, null);
  assert.equal(fs.existsSync(path.join(dir, '.aioson', 'outcomes', 'REPORT.md')), false, 'the summary never rewrites the report');
});

test('the review screen shows what the records show, or how far comparisons are, escaped', () => {
  const base = { locale: 'pt-BR', feature: 'pedidos', kind: 'feature', practices: [], measured: [], sharing: 'unset', apiBase: '/t' };
  const shown = renderFeedbackPage({ ...base, insights: { scope: 'project', lines: ['Telas <b>: 3/3 vs 1/3'] } });
  assert.match(shown, /O que suas entregas mostram/);
  assert.match(shown, /Telas &lt;b&gt;: 3\/3 vs 1\/3/);
  const waiting = renderFeedbackPage({ ...base, insights: { scope: null, lines: [], hint: waitingHint(1, 'pt-BR') } });
  assert.match(waiting, /1 entrega\(s\) registrada\(s\)/);
  const portfolio = renderFeedbackPage({ ...base, insights: { scope: 'portfolio', lines: ['x'] } });
  assert.match(portfolio, /seus projetos aioson/);
});
