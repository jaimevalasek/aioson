'use strict';

/**
 * Outcome records and sharing — the defects the second review round
 * reproduced against the released outcome wave, each replayed in the state
 * that exposed it. Every test here failed on the code before its fix.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// The whole file runs under a temporary home: the person's real
// ~/.aioson/config.json (a login, a site) must never decide a result here.
const FILE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-r2-home-'));
process.env.HOME = FILE_HOME;
process.env.USERPROFILE = FILE_HOME;
// A login on the test site in the process home too: code that reads the
// login from anywhere but the `home` it is given sees one and acts on it.
fs.mkdirSync(path.join(FILE_HOME, '.aioson'), { recursive: true });
fs.writeFileSync(path.join(FILE_HOME, '.aioson', 'config.json'), JSON.stringify({ aiosonBaseUrl: 'https://x.test', aiosonToken: 'synthetic-token' }));

const { scrubComment } = require('../src/lib/outcomes/scrub');
const { toDelivery, buildPayload, lintPayload } = require('../src/lib/outcomes/share-payload');
const share = require('../src/lib/outcomes/share');
const { sendOutbox, linkInstall } = require('../src/lib/outcomes/share-client');
const { consentView, answerConsent } = require('../src/lib/outcomes/share-flow');
const { writeRecord } = require('../src/lib/outcomes/ledger');

const CLI = path.join(__dirname, '..', 'bin', 'aioson.js');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function homeWithLogin(site = 'https://x.test') {
  const home = tmp('aioson-r2-share-home-');
  write(path.join(home, '.aioson', 'config.json'), JSON.stringify({ aiosonBaseUrl: site, aiosonToken: 'synthetic-token' }));
  return home;
}

function projectDir(n = 0) {
  const dir = tmp('aioson-r2-proj-');
  write(path.join(dir, '.aioson', 'context', 'project.context.md'), '---\nproject_name: "Acme Portal"\ninteraction_language: "pt-BR"\n---\n');
  for (let i = 0; i < n; i += 1) writeRecord(dir, record(`delivery-${i}`));
  return dir;
}

function server(calls, respond) {
  return async (url, init = {}) => {
    calls.push({ url, init });
    const out = respond ? await respond(url, init, calls.length) : null;
    return out || { ok: true, status: 200, json: async () => ({ ok: true, accepted: 1, duplicate: false, linked: false }) };
  };
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function record(feature, extra = {}) {
  return {
    schema: 1, feature, kind: 'feature', classification: 'SMALL', verdict: 'PASS', closed_at: '2026-11-27T12:00:00.000Z',
    aioson_version: '1.84.2', catalog_version: 1, shape: 'single-dev', autopilot: false,
    practices: { visual_inputs: true }, outcome: { first_pass: true, fail_cycles: 0 },
    ...extra
  };
}

// ── A01: the scrub is the layer that leaves the machine ────────────────────

test('international e-mail addresses leave the comment whole, in any script', () => {
  const cases = [
    ['fale com joão@exempló.com.br amanhã', ['joão', 'exempl']],
    ['contato: müller@bücher.de', ['müller', 'bücher']],
    ['élise@example.test respondeu', ['élise', 'example']],
    ['Contato: 用户@例子.测试. Obrigado', ['用户', '例子']],
    ['δοκιμή@παράδειγμα.δοκιμή ok', ['δοκιμή', 'παράδειγμα']],
    ['escreve para ana＠loja.com.br', ['ana', 'loja']],
    ['o servidor admin@intranet caiu', ['admin@', 'intranet']]
  ];
  for (const [input, leaks] of cases) {
    const out = scrubComment(input);
    for (const leak of leaks) assert.ok(!out.includes(leak), `"${leak}" leaked from "${input}": ${out}`);
    assert.equal(scrubComment(out), out, 'a fixed point');
  }
});

test('code the person pasted leaves the comment, prose stays', () => {
  const cases = [
    ['o fix foi if (user.isAdmin) { return next(); } e funcionou', ['isAdmin', 'return', 'next()']],
    ['Trecho: return customer.fullName', ['customer', 'fullName']],
    ['veja `const total = items.length` no fim', ['const', 'items.length']],
    ['antes:\n```js\nconst token = getToken(req);\n```\ndepois ficou ok', ['getToken', 'const token']],
    ['o handleSubmit() quebrava e o user_id vinha vazio', ['handleSubmit', 'user_id']],
    ['o <div class="card"> sumia', ['<div', 'class=']],
    ['SELECT * FROM clientes WHERE cpf = 1 travava', ['SELECT', 'clientes', 'WHERE']]
  ];
  for (const [input, leaks] of cases) {
    const out = scrubComment(input);
    for (const leak of leaks) assert.ok(!out.includes(leak), `"${leak}" leaked from "${input}": ${out}`);
    assert.equal(scrubComment(out), out, 'a fixed point');
  }
  for (const prose of [
    'O protótipo antes do código e/ou o QA com Next.js e Node.js ajudaram muito, sim/não.',
    'Precisei pedir a mesma correção duas vezes; depois foi de primeira.',
    'O login (com Google) falhou na primeira entrega(s) e o QA pegou.',
    'The return of the old screen was confusing, but JavaScript and GitHub worked.'
  ]) assert.equal(scrubComment(prose), prose);
});

test('a two-letter project name and invisible separators do not survive', () => {
  assert.ok(!/zx/i.test(scrubComment('O ZX ficou ótimo, o zx inteiro', { names: ['ZX'] })));
  const phone = scrubComment('liga 11​98765​4321 depois');
  assert.ok(!phone.includes('98765'), phone);
  assert.ok(!scrubComment('tel １１９８７６５４３２１').includes('９８７６５'), 'full-width digits are digits');
});

test('a comment stored by an older scrub is scrubbed again before it can leave', () => {
  const stale = record('checkout', { feedback: { rating: 4, good: 'fale com joão@exempló.[removido]', bad: 'o fix foi if (user.isAdmin) { return next(); }', answered_at: '2026-11-27T12:00:00.000Z' } });
  const delivery = toDelivery(stale, 'a'.repeat(24));
  assert.ok(!delivery.feedback.good.includes('joão'), delivery.feedback.good);
  assert.ok(!delivery.feedback.bad.includes('isAdmin'), delivery.feedback.bad);
  assert.equal(lintPayload(buildPayload([delivery], { now: 0 }).markdown).ok, true);
});

test('the screen and the consent promise only what the scrub removes', () => {
  const { STRINGS } = require('../src/lib/outcomes/feedback-page');
  const { CONSENT } = require('../src/lib/outcomes/feedback-consent');
  for (const T of [STRINGS['pt-BR'], STRINGS.en]) assert.match(T.preview_note, /c[óo]d/i, 'code snippets are named among what is removed');
  for (const C of [CONSENT['pt-BR'], CONSENT.en]) {
    assert.doesNotMatch(C.items[0], /^(Nunca vai código|Never code)/, 'no blanket promise the scrub cannot keep');
  }
});

// ── A07 / R2-A6: a send never links; an unlink on the site holds ──────────

test('a send never links the install, an explicit link does, and an unlink on the site holds', async () => {
  const home = homeWithLogin('https://x.test');
  share.setSharing({ choice: 'on', home, site: 'https://x.test' });
  const secret = share.readSharing(home).install_secret;
  const dir = projectDir();
  share.enqueue(toDelivery(record('a'), share.deliveryId(secret, dir, 'a')), home);
  const calls = [];
  await sendOutbox({ home, env: {}, fetchImpl: server(calls) });
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/api/outcomes/v1/reports'], 'a login made before the consent links nothing by itself');
  assert.equal(share.readSharing(home).linked_at, null);

  const linkCalls = [];
  const linked = await linkInstall({ baseUrl: 'https://x.test', token: 'synthetic-token', home, env: {}, fetchImpl: server(linkCalls, () => ({ ok: true, status: 200, json: async () => ({ ok: true, linked: true }) })) });
  assert.equal(linked.linked, true);
  assert.ok(share.readSharing(home).linked_at);

  // The member unlinks on the site: the next send says so, and nothing relinks.
  share.enqueue(toDelivery(record('b'), share.deliveryId(secret, dir, 'b')), home);
  const after = [];
  await sendOutbox({ home, env: {}, fetchImpl: server(after) });
  assert.deepEqual(after.map((c) => new URL(c.url).pathname), ['/api/outcomes/v1/reports']);
  assert.equal(share.readSharing(home).linked_at, null, 'unlinked on the site, unlinked here, and it stays so');
});

test('a link asked before the first send happens once that send makes the install known', async () => {
  const home = homeWithLogin('https://x.test');
  share.setSharing({ choice: 'on', home, site: 'https://x.test' });
  const notYet = await linkInstall({ baseUrl: 'https://x.test', token: 'synthetic-token', home, env: {}, fetchImpl: server([], () => ({ ok: false, status: 404, json: async () => ({ ok: false, error: 'not_found' }) })) });
  assert.equal(notYet.reason, 'not_sent_yet');
  share.enqueue(toDelivery(record('a'), 'a'.repeat(24)), home);
  const calls = [];
  await sendOutbox({ home, env: {}, fetchImpl: server(calls, (url) => (url.endsWith('/link') ? { ok: true, status: 200, json: async () => ({ ok: true, linked: true }) } : null)) });
  assert.deepEqual(calls.map((c) => new URL(c.url).pathname), ['/api/outcomes/v1/reports', '/api/outcomes/v1/link']);
  assert.ok(share.readSharing(home).linked_at);
  share.enqueue(toDelivery(record('b'), 'b'.repeat(24)), home);
  const later = [];
  await sendOutbox({ home, env: {}, fetchImpl: server(later) });
  assert.deepEqual(later.map((c) => new URL(c.url).pathname), ['/api/outcomes/v1/reports'], 'the pending link is used once');
});

// ── A11: the destination is the one consented to ──────────────────────────

test('sends go only to the site consented to, never to the configured site or AIOSON_BASE_URL', async () => {
  const home = homeWithLogin('https://other.test');
  const saved = process.env.AIOSON_BASE_URL;
  process.env.AIOSON_BASE_URL = 'https://env.test';
  try {
    share.setSharing({ choice: 'on', home });
    assert.equal(share.readSharing(home).site, 'https://aioson.com', 'the screen shows aioson.com; the consent is for it');
    share.enqueue(toDelivery(record('a'), 'a'.repeat(24)), home);
    const calls = [];
    await sendOutbox({ home, env: {}, fetchImpl: server(calls) });
    assert.equal(new URL(calls[0].url).origin, 'https://aioson.com');
    share.enqueue(toDelivery(record('b'), 'b'.repeat(24)), home);
    const elsewhere = [];
    const refused = await sendOutbox({ home, env: {}, baseUrl: 'https://other.test', fetchImpl: server(elsewhere) });
    assert.equal(refused.reason, 'site_not_consented');
    assert.equal(elsewhere.length, 0);
    assert.throws(() => share.setSharing({ choice: 'on', home, site: 'https://other.test' }), (err) => err.code === 'OUTCOME_SITE_CHANGE', 'what was sent to one site is deleted there before another site is consented');
  } finally {
    if (saved === undefined) delete process.env.AIOSON_BASE_URL; else process.env.AIOSON_BASE_URL = saved;
  }
});

// ── A09: the ACK removes only the version it acknowledges ─────────────────

test('the acknowledgement of a sent version never removes a newer one from the queue', async () => {
  const home = homeWithLogin();
  share.setSharing({ choice: 'on', home, site: 'https://x.test' });
  const id = 'c'.repeat(24);
  share.enqueue(toDelivery(record('a'), id), home);
  const calls = [];
  const rated = toDelivery(record('a', { feedback: { rating: 5, good: 'ótimo', bad: '', answered_at: '2026-11-27T13:00:00.000Z' } }), id);
  await sendOutbox({ home, env: {}, fetchImpl: server(calls, (url, init, n) => { if (n === 1) share.enqueue(rated, home); return null; }) });
  assert.ok(!calls[0].init.body.includes('5/5'), 'the first send carried the unrated version');
  assert.equal(calls.length, 2, 'the rating that arrived during the send stays queued, and goes next');
  assert.match(calls[1].init.body, /Sua nota: 5\/5/);
  assert.equal(share.readOutbox(home).length, 0);
});

// ── A04: the consent queues what its preview showed ───────────────────────

test('the consent queues exactly the deliveries its preview showed', () => {
  const home = homeWithLogin();
  const dir = projectDir(6);
  const view = consentView(dir, { home, locale: 'pt-BR', aiosonVersion: '1.85.0' });
  assert.equal(view.deliveries, 6);
  writeRecord(dir, record('closed-in-another-chat'));
  const answer = answerConsent(dir, 'share', view, { home });
  assert.equal(answer.queued, 6);
  assert.equal(share.readOutbox(home).length, 6, 'a delivery that appeared after the preview is not in the first batch');
});

// ── R2-A1: "not now" asks again once, by date, across projects ────────────

test('"not now" asks again once, a month later, whichever project is open', () => {
  const home = homeWithLogin();
  const day = 24 * 60 * 60 * 1000;
  const t0 = Date.parse('2026-11-01T12:00:00Z');
  share.setSharing({ choice: 'declined', home, now: t0, records: 3 });
  const ask = (recordCount, now) => share.shouldAskConsent({ sharing: share.readSharing(home), recordCount, now });
  assert.equal(ask(15, t0 + day), false, 'a bigger project the next day is not a reason to ask again');
  assert.equal(ask(3, t0 + 31 * day), true, 'once, a month later');
  share.setSharing({ choice: 'declined', home, now: t0 + 31 * day, records: 3 });
  assert.equal(ask(999, t0 + 400 * day), false, 'the second "not now" is the last question');
});

// ── R2-C1: outside a project, the preview says what really goes ───────────

function cliEnv(home) {
  return { ...process.env, HOME: home, USERPROFILE: home, AIOSON_PROJECT_REGISTRY: 'false', AIOSON_OUTCOME_SHARE: 'off', AIOSON_BASE_URL: '' };
}

test('outcome:share outside a project says only the next deliveries go, in the language asked, and --on keeps it', () => {
  const home = tmp('aioson-r2-cli-home-');
  const env = cliEnv(home);
  const preview = spawnSync(process.execPath, [CLI, 'outcome:share', home, '--preview', '--locale=en', '--json'], { encoding: 'utf8', env });
  assert.equal(preview.status, 0, preview.stderr);
  const shown = JSON.parse(preview.stdout);
  assert.equal(shown.example, true);
  assert.equal(shown.scope, 'next_deliveries');
  assert.match(shown.label, /next deliver/i, 'the label a desktop client shows comes from the CLI');
  assert.match(shown.label, /every aioson project/i);
  assert.doesNotMatch(shown.markdown, /O protótipo/, 'an English preview carries no Portuguese sample comment');
  assert.match(shown.markdown, /What went well/);
  const on = spawnSync(process.execPath, [CLI, 'outcome:share', home, '--on', '--locale=en', '--json'], { encoding: 'utf8', env });
  assert.equal(on.status, 0, on.stderr);
  const turned = JSON.parse(on.stdout);
  assert.deepEqual([turned.queued, turned.locale, turned.site, turned.scope], [0, 'en', 'https://aioson.com', 'next_deliveries']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, '.aioson', 'outcomes-sharing.json'), 'utf8')).locale, 'en');
});

test('outcome:share --on names the site it consents to and never takes AIOSON_BASE_URL as one', () => {
  const home = tmp('aioson-r2-cli-home-');
  const dir = projectDir(2);
  const on = spawnSync(process.execPath, [CLI, 'outcome:share', dir, '--on', '--json'], { encoding: 'utf8', env: { ...cliEnv(home), AIOSON_BASE_URL: 'https://env.test' } });
  assert.equal(on.status, 0, on.stderr);
  const turned = JSON.parse(on.stdout);
  assert.equal(turned.site, 'https://aioson.com');
  assert.equal(turned.queued, 2);
  const local = spawnSync(process.execPath, [CLI, 'outcome:share', tmp('aioson-r2-cli-home-'), '--on', '--base-url=http://127.0.0.1:3000', '--json'], { encoding: 'utf8', env: cliEnv(tmp('aioson-r2-cli-home-')) });
  assert.equal(JSON.parse(local.stdout).site, 'http://127.0.0.1:3000', 'a developer consents to the local site by name');
});

// ── R2-A2: every command the outcome texts cite exists ────────────────────

test('every aioson command the outcome messages and docs cite exists, and the spoken form auth login works', () => {
  const root = path.join(__dirname, '..');
  const source = fs.readFileSync(path.join(root, 'src', 'cli.js'), 'utf8');
  // Plain commands are COMMAND_TABLE rows, `[[names], (input) => run(input)]`.
  const tableNames = [...source.matchAll(/^\s*\[\[([^\]]*)\], \(input\) => /gm)].flatMap(([, list]) => [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const dispatched = new Set([...tableNames, ...[...source.matchAll(/command\s*===\s*'([^']+)'/g)].map((m) => m[1])]);
  const outcomeDir = path.join(root, 'src', 'lib', 'outcomes');
  const files = [
    ...fs.readdirSync(outcomeDir).map((n) => path.join(outcomeDir, n)),
    ...fs.readdirSync(path.join(root, 'src', 'commands')).filter((n) => /^outcome|^auth|^briefing-attach/.test(n)).map((n) => path.join(root, 'src', 'commands', n)),
    path.join(root, 'src', 'lib', 'briefing-attach.js'),
    path.join(root, 'docs', 'pt', '5-referencia', 'resultados-e-avaliacao.md'),
    path.join(root, 'docs', 'pt', '5-referencia', 'aioson-com-store.md')
  ];
  const missing = [];
  let spoken = 0;
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/\baioson ([a-z][a-z0-9-]*:[a-z0-9:-]*[a-z0-9])/g)) if (!dispatched.has(m[1])) missing.push(`${path.basename(file)}: ${m[1]}`);
    spoken += [...text.matchAll(/\baioson auth (?:login|logout|status)\b/g)].length;
  }
  assert.deepEqual([...new Set(missing)], []);
  // The spoken form people type from a sentence ("aioson auth login") runs.
  const home = tmp('aioson-r2-cli-home-');
  const status = spawnSync(process.execPath, [CLI, 'auth', 'status', '--json'], { encoding: 'utf8', env: cliEnv(home) });
  assert.equal(status.status, 0, `${spoken} spoken citation(s); ${status.stdout}${status.stderr}`);
  assert.equal(JSON.parse(status.stdout).ok, true);
});

// ── R2-A3: a record this version cannot read is never overwritten ─────────

const { recordOutcome, refreshReport } = require('../src/lib/outcomes/record');
const { readRecord, readRecords } = require('../src/lib/outcomes/ledger');
const { closeFinishedSimplePlans } = require('../src/lib/outcomes/simple-plan-hook');
const { captureAtClose } = require('../src/lib/outcomes/close-hook');

test('a record with merge-conflict markers is kept as it is, and the close says so', async () => {
  const dir = projectDir();
  const rated = JSON.stringify(record('checkout', { outcome: { first_pass: false, fail_cycles: 2 }, feedback: { rating: 5, good: 'ótimo', bad: '', answered_at: '2026-11-27T13:00:00.000Z' } }), null, 2);
  const conflicted = `<<<<<<< HEAD\n${rated}\n=======\n${rated.replace('"rating": 5', '"rating": 4')}\n>>>>>>> other\n`;
  const file = path.join(dir, '.aioson', 'outcomes', 'checkout.json');
  write(file, conflicted);
  const capture = await captureAtClose({ targetDir: dir, slug: 'checkout', verdict: 'PASS' });
  assert.equal(capture.ok, false);
  assert.match(capture.line, /checkout\.json/);
  assert.match(capture.line, /left as it is|could not be read/);
  assert.equal(fs.readFileSync(file, 'utf8'), conflicted, 'the person\'s rating and rounds are still there to resolve');
  const report = refreshReport(dir, { locale: 'en' });
  assert.match(report.markdown, /checkout\.json/, 'the report says a record was not read');
});

test('a record written by a newer aioson is read with its unknown keys dropped, and never rewritten', async () => {
  const dir = projectDir();
  const newer = { ...record('fix-nav', { kind: 'simple-plan', classification: null, verdict: 'DONE', shape: 'simple-plan', feedback: { rating: 5, good: 'ótimo', bad: '', answered_at: '2026-11-27T13:00:00.000Z', mood: 'calm' } }), outcome: { first_pass: null, fail_cycles: 0, review_minutes: 4 }, provenance: 'v2' };
  const file = path.join(dir, '.aioson', 'outcomes', 'fix-nav.json');
  write(file, `${JSON.stringify(newer, null, 2)}\n`);
  const before = fs.readFileSync(file, 'utf8');
  const read = readRecord(dir, 'fix-nav');
  assert.ok(read, 'tolerated like an unknown practice');
  assert.equal(read.feedback.rating, 5);
  assert.ok(!('review_minutes' in read.outcome) && !('provenance' in read) && !('mood' in read.feedback));
  assert.deepEqual(readRecords(dir).map((r) => r.feature), ['fix-nav']);
  const today = new Date(Date.now()).toISOString().slice(0, 10);
  write(path.join(dir, '.aioson', 'context', 'simple-plans', 'fix-nav.md'), `---\nstatus: done\nupdated_at: ${today}\n---\n\n# Fix nav\n`);
  const closed = await closeFinishedSimplePlans(dir);
  assert.deepEqual(closed.recorded, []);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'an older CLI never erases what a newer one wrote');
  const direct = await recordOutcome(dir, 'fix-nav', { kind: 'simple-plan', verdict: 'DONE' });
  assert.equal(direct.ok, false);
  assert.equal(direct.reason, 'record_kept');
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

// ── A03 + R2-A9: a simple plan "just finished" is read like the archiver reads it ──

function daysAgo(n) {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

test('a legacy plan (fields under the title) with an old date and a fresh checkout is not a new delivery', async () => {
  const dir = projectDir();
  const plans = path.join(dir, '.aioson', 'context', 'simple-plans');
  write(path.join(plans, 'old-format.md'), `# Legacy plan\n\nstatus: done\nupdated_at: ${daysAgo(32)}\n\n## Steps\n\n- a\n`);
  write(path.join(plans, 'old-bold.md'), `# Legacy plan\n\n- **status:** done\n- **updated_at:** ${daysAgo(40)}\n\n## Steps\n`);
  const result = await closeFinishedSimplePlans(dir);
  assert.deepEqual(result.recorded, [], 'the file time a checkout rewrote never beats the date the plan states');
});

test('a plan seen open by an earlier scan and done now is recorded, even with a stale updated_at', async () => {
  const dir = projectDir();
  const file = path.join(dir, '.aioson', 'context', 'simple-plans', 'fix-footer.md');
  write(file, `---\nstatus: in_progress\ncreated_at: ${daysAgo(5)}\nupdated_at: ${daysAgo(5)}\n---\n\n# Fix footer\n`);
  assert.deepEqual((await closeFinishedSimplePlans(dir)).recorded, []);
  write(file, `---\nstatus: done\ncreated_at: ${daysAgo(5)}\nupdated_at: ${daysAgo(5)}\n---\n\n# Fix footer\n`);
  assert.deepEqual((await closeFinishedSimplePlans(dir)).recorded, ['fix-footer'], 'the status changed to done since the last scan: it just finished');
  assert.deepEqual((await closeFinishedSimplePlans(dir)).recorded, [], 'once');
});

// ── R2-A8: the record counts this delivery's findings, once each ──────────

const { measureOutcome } = require('../src/lib/outcomes/measures');
const { collectFeatureSources } = require('../src/lib/retro/retro-sources');

test('a QA report of a feature whose slug contains this one is not this delivery\'s', async () => {
  const dir = projectDir();
  const ctxDir = path.join(dir, '.aioson', 'context');
  write(path.join(ctxDir, 'qa-report-login-sso.md'), '---\nverdict: PASS\ncreated_at: 2026-11-20\n---\n# QA login-sso\n\n| ID | Severity | Title |\n|---|---|---|\n| H-01 | high | sso token not refreshed |\n| M-01 | medium | wording |\n');
  const outcome = await measureOutcome({ targetDir: dir, ctxDir, slug: 'login', verdict: 'PASS' });
  assert.equal(outcome.first_pass, null, 'no report and no trail of its own: unknown, never "passed"');
  assert.equal(outcome.findings_high, 0);
  write(path.join(ctxDir, 'qa-report-login.md'), '---\nverdict: PASS\ncreated_at: 2026-11-21\n---\n# QA login\n\n| ID | Severity | Title |\n|---|---|---|\n| L-01 | low | label |\n');
  write(path.join(ctxDir, 'qa-report-login-round-2.md'), '---\nverdict: PASS\ncreated_at: 2026-11-22\n---\n# QA login, round 2\n\n| ID | Severity | Title |\n|---|---|---|\n| L-02 | low | spacing |\n');
  assert.equal(collectFeatureSources(dir, 'login').counts.qa_reports, 2, 'its own report and its second round');
  assert.equal(collectFeatureSources(dir, 'login-sso').counts.qa_reports, 1);
});

test('one finding listed in the QA report and in its corrections plan counts once', async () => {
  const dir = projectDir();
  const ctxDir = path.join(dir, '.aioson', 'context');
  write(path.join(ctxDir, 'qa-report-cart.md'), '---\nverdict: PASS\ncreated_at: 2026-11-20\n---\n# QA cart\n\n| ID | Severity | Title |\n|---|---|---|\n| M-01 | medium | total rounding |\n');
  write(path.join(dir, '.aioson', 'plans', 'cart', 'corrections-1.md'), '---\nstatus: resolved\ncreated: 2026-11-20\n---\n# Corrections\n\n### M-01 — total rounding (medium)\nFile: src/cart.js\n');
  const outcome = await measureOutcome({ targetDir: dir, ctxDir, slug: 'cart', verdict: 'PASS' });
  assert.equal(outcome.findings_medium, 1);
});

// ── A02: the portfolio compares inside each project (Simpson) ─────────────

const { bestInsights } = require('../src/lib/outcomes/insights');
const { practiceTips } = require('../src/lib/outcomes/tips');

function stratum(prefix, withPass, withN, withoutPass, withoutN) {
  const make = (tag, used, n, passes) => Array.from({ length: n }, (_, i) => record(`${prefix}-${tag}-${i}`, { practices: { visual_inputs: used }, outcome: { first_pass: i < passes, fail_cycles: 0 } }));
  return [...make('yes', true, withN, withPass), ...make('no', false, withoutN, withoutPass)];
}

test('a practice worse inside every project is never shown as better for the portfolio', async () => {
  const a = stratum('a', 18, 20, 3, 3);
  const b = stratum('b', 0, 3, 2, 20);
  const dirA = projectDir();
  const dirB = projectDir();
  for (const r of a) writeRecord(dirA, r);
  for (const r of b) writeRecord(dirB, r);
  const home = tmp('aioson-r2-portfolio-home-');
  write(path.join(home, '.aioson', 'projects.json'), JSON.stringify({ version: 1, projects: [{ path: dirA }, { path: dirB }] }));
  const found = bestInsights(dirA, { locale: 'en', home });
  assert.deepEqual(found.lines, [], 'the union says 18/23 vs 5/23; each project says worse');
  assert.deepEqual(await practiceTips('unused', { agent: 'product', records: [], portfolio: [a, b] }), []);
});

test('the portfolio suggests a practice better inside each project, and never against this project', () => {
  const a = stratum('a', 3, 3, 0, 3);
  const b = stratum('b', 3, 3, 1, 3);
  const found = bestInsights('unused', { locale: 'en', records: [], portfolio: [a, b] });
  assert.equal(found.scope, 'portfolio');
  assert.match(found.lines[0], /first-pass QA in 6\/6 with it vs 1\/6 without/);
  const ownWorse = stratum('own', 0, 3, 3, 3);
  const local = bestInsights('unused', { locale: 'en', records: ownWorse, portfolio: [ownWorse, a, b] });
  assert.deepEqual(local.lines, [], 'here the practice went with worse results: the portfolio does not say otherwise');
});

// ── E01: --insights says which language its lines are in ──────────────────

test('outcome:report --insights in es or fr answers in English and says so; pt-BR stays Portuguese', () => {
  const dir = projectDir();
  for (const r of stratum('own', 3, 3, 0, 3)) writeRecord(dir, r);
  const home = tmp('aioson-r2-cli-home-');
  const run = (locale) => JSON.parse(spawnSync(process.execPath, [CLI, 'outcome:report', dir, '--insights', `--locale=${locale}`, '--json'], { encoding: 'utf8', env: cliEnv(home) }).stdout);
  for (const locale of ['es', 'fr', 'ar']) {
    const out = run(locale);
    assert.equal(out.locale, 'en', locale);
    assert.match(out.lines[0], /first-pass QA/);
  }
  const pt = run('pt-BR');
  assert.equal(pt.locale, 'pt-BR');
  assert.match(pt.lines[0], /QA de primeira/);
});

// ── R2-E1: the detached screen process gets only flags it reads ───────────

test('the detached review screen is launched with flags outcome:feedback reads', () => {
  const { serveArgs } = require('../src/lib/outcomes/invite');
  assert.deepEqual(serveArgs('/p', 'checkout'), ['outcome:feedback', '/p', '--feature=checkout']);
});

test('the document practice names only the kinds the source pack counts as documents', () => {
  const { LABELS } = require('../src/lib/outcomes/practices');
  const { classifyPath } = require('../src/lib/briefing-source-pack');
  for (const [ext, word] of [['.pdf', 'PDF'], ['.docx', 'Word']]) {
    const counted = classifyPath(`file${ext}`).family === 'document';
    for (const label of Object.values(LABELS.document_inputs)) assert.equal(label.includes(word), counted, `${label} / ${ext}`);
  }
});

test('outcome:share --on --preview-id refuses when the deliveries changed since the preview', () => {
  const home = tmp('aioson-r2-cli-home-');
  const env = cliEnv(home);
  const dir = projectDir(2);
  const run = (...args) => spawnSync(process.execPath, [CLI, 'outcome:share', dir, ...args, '--json'], { encoding: 'utf8', env });
  const shown = JSON.parse(run('--preview').stdout);
  assert.match(shown.preview_id, /^[a-f0-9]{16}$/);
  writeRecord(dir, record('closed-after-the-preview'));
  const stale = run('--on', `--preview-id=${shown.preview_id}`);
  assert.equal(stale.status, 1);
  assert.equal(JSON.parse(stale.stdout).reason, 'preview_changed');
  assert.notEqual(share.readSharing(home).state, 'on', 'nothing was consented to');
  const fresh = JSON.parse(run('--preview').stdout);
  const on = run('--on', `--preview-id=${fresh.preview_id}`);
  assert.equal(on.status, 0, on.stdout);
  assert.equal(JSON.parse(on.stdout).queued, 3);
});
