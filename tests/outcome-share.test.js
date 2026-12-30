'use strict';

/**
 * Sharing outcomes with aioson.com — opt-in, and nothing leaves that the
 * person could not read first. The promises checked here:
 *   - no identity and no send before the person says yes; the question comes
 *     only when there is something worth showing, "not now" comes back once
 *     a month later, "never" never;
 *   - the text sent is byte-for-byte the text generated from its validated
 *     data block (one extra character, key or unscrubbed comment refuses it);
 *   - the delivery id is opaque and stable;
 *   - send / link / forget speak the contract, keep the queue when offline,
 *     and forget deletes the server copy before forgetting here;
 *   - the review screen asks with the exact preview and stays open until the
 *     question is answered;
 *   - `aioson auth login` completes the site's PKCE browser flow.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const share = require('../src/lib/outcomes/share');
const { toDelivery, buildPayload, lintPayload, renderPayload } = require('../src/lib/outcomes/share-payload');
const { sendOutbox, linkInstall, forgetInstall } = require('../src/lib/outcomes/share-client');
const { consentView, answerConsent, queueRecord, fixtureInRealHome } = require('../src/lib/outcomes/share-flow');
const { writeRecord } = require('../src/lib/outcomes/ledger');
const { openFeedbackScreen } = require('../src/lib/outcomes/screen');

const NO_ENV = {};

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function project() {
  const dir = tmp('aioson-share-');
  fs.mkdirSync(path.join(dir, '.aioson', 'context'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'context', 'project.context.md'), '---\nproject_name: "Acme Portal"\ninteraction_language: "pt-BR"\n---\n');
  return dir;
}

function record(feature, extra = {}) {
  return {
    schema: 1, feature, kind: 'feature', classification: 'SMALL', verdict: 'PASS', closed_at: '2026-11-27T12:00:00.000Z',
    aioson_version: '1.84.2', catalog_version: 1, shape: 'single-dev', autopilot: false,
    practices: { visual_inputs: true, prd_reviewed: false, shakedown: null },
    outcome: { first_pass: true, fail_cycles: 0, findings_critical: 0, findings_high: 1, findings_medium: 0, findings_low: 2, compactions: null, tokens: null, duration_hours: 5.5, agent_sessions: null, gate_reds: 0 },
    ...extra
  };
}

function projectWith(n) {
  const dir = project();
  for (let i = 0; i < n; i += 1) writeRecord(dir, record(`feature-${i}`));
  return dir;
}

function mockFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    const route = routes.find((r) => url.includes(r.match) && (!r.method || r.method === (init.method || 'GET')));
    if (!route) throw new Error(`offline: ${url}`);
    return { ok: route.status < 300, status: route.status, json: async () => route.body };
  };
  fn.calls = calls;
  return fn;
}

test('nothing exists before consent; the question waits for something to show and respects "never"', () => {
  const home = tmp('aioson-share-home-');
  const s = share.readSharing(home);
  assert.equal(s.state, 'unset');
  assert.equal(s.install_id, undefined);
  assert.equal(share.shouldAskConsent({ sharing: s, recordCount: 2 }), false);
  assert.equal(share.shouldAskConsent({ sharing: s, recordCount: 3 }), true);
  assert.equal(share.shouldAskConsent({ sharing: s, recordCount: 1, strongEvidence: true }), true);
  const at = Date.parse('2026-11-01T12:00:00Z');
  share.setSharing({ choice: 'declined', home, records: 3, now: at });
  const declined = share.readSharing(home);
  assert.equal(share.shouldAskConsent({ sharing: declined, recordCount: 13, now: at + 29 * 24 * 60 * 60 * 1000 }), false);
  assert.equal(share.shouldAskConsent({ sharing: declined, recordCount: 3, now: at + 30 * 24 * 60 * 60 * 1000 }), true);
  share.setSharing({ choice: 'never', home });
  assert.equal(share.shouldAskConsent({ sharing: share.readSharing(home), recordCount: 999 }), false);
  assert.equal(share.readSharing(home).install_id, undefined, 'declining never creates an identity');
  share.setSharing({ choice: 'on', home });
  const on = share.readSharing(home);
  assert.match(on.install_id, /^[0-9a-f-]{36}$/);
  assert.match(on.install_secret, /^[A-Za-z0-9_-]{43}$/);
  // Consent given to an older description of what is sent is not consent.
  const file = share.sharingPath(home);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), consent_version: 0 }));
  assert.equal(share.readSharing(home).state, 'unset');
});

test('the delivery id is opaque, stable, and differs per project', () => {
  const secret = crypto.randomBytes(32).toString('base64url');
  const a = project();
  const b = project();
  assert.match(share.deliveryId(secret, a, 'checkout'), /^[a-f0-9]{24}$/);
  assert.equal(share.deliveryId(secret, a, 'checkout'), share.deliveryId(secret, a, 'checkout'));
  assert.notEqual(share.deliveryId(secret, a, 'checkout'), share.deliveryId(secret, b, 'checkout'));
});

test('the sent text is exactly the text generated from its validated data block', () => {
  const deliveries = [toDelivery(record('a', { feedback: { rating: 4, good: 'O protótipo ajudou', bad: '', answered_at: '2026-11-27T12:00:00.000Z' } }), 'a'.repeat(24))];
  const { markdown, payload } = buildPayload(deliveries, { aiosonVersion: '1.85.0', now: Date.parse('2026-11-27T13:00:00Z') });
  assert.deepEqual(lintPayload(markdown).errors, []);
  assert.ok(!('compactions' in payload.deliveries[0].outcome), 'only the contract keys go');
  assert.match(markdown, /Telas ou referências em imagem na entrada/);
  assert.match(markdown, /Sua nota: 4\/5/);
  assert.equal(lintPayload(renderPayload(payload, 'en')).ok, true, 'the English text is accepted too');
  const tampered = [
    markdown.replace('O protótipo ajudou', 'O protótipo da Acme em C:\\dev\\acme ajudou'),
    markdown + 'nota extra\n',
    markdown.replace('"verdict": "PASS"', '"verdict": "PASS",\n      "project": "Acme"'),
    markdown.replace('# aioson: resultados compartilhados', '# Projeto Acme'),
    `${markdown}\n\`\`\`json aioson-outcomes\n{}\n\`\`\`\n`
  ];
  for (const text of tampered) assert.equal(lintPayload(text).ok, false, text.slice(0, 80));
  const unscrubbed = buildPayload([{ ...deliveries[0], feedback: { rating: 4, good: 'veja https://acme.com', bad: '' } }], { now: 0 }).markdown;
  assert.match(lintPayload(unscrubbed).errors.join(), /not scrubbed/);
});

test('a fixture never enters the outbox of the person running the tests, however they run', () => {
  const real = os.userInfo().homedir;
  const repo = path.resolve(__dirname, '..');
  const runner = { NODE_TEST_CONTEXT: 'child-v8' };
  assert.equal(fixtureInRealHome(project(), real, {}), true, 'a test file run as a plain process has no runner variable');
  assert.equal(fixtureInRealHome(repo, real, runner), true);
  assert.equal(fixtureInRealHome(project(), tmp('aioson-share-home-'), runner), false, 'an isolated home still queues');
  assert.equal(fixtureInRealHome(repo, real, {}), false, 'a real delivery still queues');
  assert.equal(queueRecord(project(), record('feature-0'), { home: real }), false);
});

test('send speaks the contract, drops what the server accepted, and keeps the queue offline', async () => {
  const home = tmp('aioson-share-home-');
  const dir = projectWith(2);
  assert.equal((await sendOutbox({ home, env: NO_ENV, baseUrl: 'https://x.test', fetchImpl: mockFetch([]) })).reason, 'not_shared');
  share.setSharing({ choice: 'on', home, site: 'https://x.test' });
  for (const r of [record('feature-0'), record('feature-1')]) queueRecord(dir, r, { home });
  assert.equal(share.readOutbox(home).length, 2);
  const offline = await sendOutbox({ home, env: NO_ENV, baseUrl: 'https://x.test', fetchImpl: mockFetch([]) });
  assert.equal(offline.reason, 'offline');
  assert.equal(share.readOutbox(home).length, 2, 'offline keeps the queue');
  const fetchImpl = mockFetch([{ match: '/api/outcomes/v1/reports', method: 'POST', status: 200, body: { ok: true, accepted: 2, duplicate: false } }]);
  const sent = await sendOutbox({ home, env: NO_ENV, baseUrl: 'https://x.test', fetchImpl });
  assert.equal(sent.sent, 2);
  const call = fetchImpl.calls[0];
  const s = share.readSharing(home);
  assert.equal(call.init.headers['x-aioson-install-id'], s.install_id);
  assert.equal(call.init.headers['x-aioson-install-secret'], share.authSecret(s.install_secret));
  assert.notEqual(call.init.headers['x-aioson-install-secret'], s.install_secret, 'the local secret itself never leaves');
  assert.match(call.init.headers['x-aioson-install-secret'], /^[A-Za-z0-9_-]{43}$/);
  assert.match(call.init.headers['content-type'], /^text\/markdown/);
  assert.equal(lintPayload(call.init.body).ok, true);
  assert.ok(!call.init.body.includes('feature-0'), 'slugs never leave');
  assert.equal(share.readOutbox(home).length, 0);
  assert.ok(s.last_sent_at);
  assert.equal((await sendOutbox({ home, env: { NODE_TEST_CONTEXT: 'child' } })).reason, 'test_run');
});

test('link joins the install to the account; forget deletes on the server before forgetting here', async () => {
  const home = tmp('aioson-share-home-');
  assert.equal((await linkInstall({ baseUrl: 'https://x.test', token: 't', home, env: NO_ENV, fetchImpl: mockFetch([]) })).reason, 'no_install');
  share.setSharing({ choice: 'on', home, site: 'https://x.test' });
  const linkFetch = mockFetch([{ match: '/api/outcomes/v1/link', method: 'POST', status: 200, body: { ok: true, linked: true } }]);
  const linked = await linkInstall({ baseUrl: 'https://x.test', token: 'tok', home, env: NO_ENV, fetchImpl: linkFetch });
  assert.equal(linked.linked, true);
  assert.equal(linkFetch.calls[0].init.headers.authorization, 'Bearer tok');
  assert.deepEqual(Object.keys(JSON.parse(linkFetch.calls[0].init.body)), ['install_id', 'install_secret']);
  assert.equal(JSON.parse(linkFetch.calls[0].init.body).install_secret, share.authSecret(share.readSharing(home).install_secret));
  const elsewhere = await linkInstall({ baseUrl: 'https://other.test', token: 'tok', home, env: NO_ENV, fetchImpl: linkFetch });
  assert.equal(elsewhere.reason, 'other_site', 'a login on another site never receives the install');
  const notYet = await linkInstall({ baseUrl: 'https://x.test', token: 'tok', home, env: NO_ENV, fetchImpl: mockFetch([{ match: '/link', status: 404, body: { ok: false, error: 'not_found' } }]) });
  assert.deepEqual([notYet.linked, notYet.reason], [false, 'not_sent_yet']);
  assert.ok(share.readSharing(home).link_requested_at, 'the link the person asked for waits for the first send');

  const offline = await forgetInstall({ baseUrl: 'https://x.test', home, fetchImpl: mockFetch([]) });
  assert.equal(offline.reason, 'offline');
  assert.ok(share.readSharing(home).install_id, 'nothing forgotten here while the server copy remains');
  const id = share.readSharing(home).install_id;
  const delFetch = mockFetch([{ match: `/api/outcomes/v1/installations/${id}`, method: 'DELETE', status: 200, body: { ok: true, deleted: true } }]);
  const forgot = await forgetInstall({ baseUrl: 'https://x.test', home, fetchImpl: delFetch });
  assert.equal(forgot.reason, 'deleted');
  assert.equal(share.readSharing(home).state, 'never');
  assert.equal(share.readSharing(home).install_id, undefined);
});

test('the review screen asks with the exact preview and stays open until the question is answered', async () => {
  const home = tmp('aioson-share-home-');
  const dir = projectWith(3);
  const view = consentView(dir, { home, locale: 'pt-BR', aiosonVersion: '1.85.0' });
  assert.ok(view && view.ask);
  assert.equal(lintPayload(view.markdown).ok, true, 'the preview is a sendable text');
  let url;
  let sends = 0;
  const screen = openFeedbackScreen({
    targetDir: dir, slug: 'feature-2', home, timeoutMs: 10000,
    opener: async (u) => { url = u; return true; },
    send: async () => { sends += 1; return { sent: 0, reason: 'stub' }; }
  });
  while (!url) await new Promise((r) => setTimeout(r, 10));
  const page = await (await fetch(url)).text();
  assert.match(page, /Compartilhar com o aioson.com\?/);
  assert.match(page, /Nunca perguntar/);
  const post = (route, body) => fetch(`${url}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal((await post('answer', { rating: 5, good: 'ótimo', bad: '' })).status, 200);
  assert.equal((await fetch(url)).status, 200, 'still open: the sharing question is pending');
  assert.equal((await post('consent', { choice: 'share' })).status, 200);
  const outcome = await screen;
  assert.deepEqual([outcome.action, outcome.consent, sends], ['answered', 'share', 1]);
  const s = share.readSharing(home);
  assert.equal(s.state, 'on');
  assert.equal(share.readOutbox(home).length, 3, 'the deliveries the person saw are queued');
  assert.ok(share.readOutbox(home).some((d) => d.feedback && d.feedback.rating === 5), 'the answer rides along');
  assert.equal(answerConsent(dir, 'bogus', view, { home }).ok, false);
});

test('auth login completes the site\'s PKCE browser flow and links the outcome install', { timeout: 15000 }, async (ctx) => {
  const home = tmp('aioson-share-home-');
  // The browser flow only runs where auth sees a browser: CI (GitHub sets CI=true),
  // WSL or SSH without a display send it to paste mode, whose real prompt waits on
  // the test runner's stdin forever. Clear them here and put them back after.
  const saved = {};
  for (const key of ['HOME', 'USERPROFILE', 'CI', 'WSL_DISTRO_NAME', 'WSL_INTEROP', 'SSH_CLIENT']) saved[key] = process.env[key];
  ctx.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.CI;
  delete process.env.WSL_DISTRO_NAME;
  delete process.env.WSL_INTEROP;
  delete process.env.SSH_CLIENT;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete require.cache[require.resolve('../src/commands/config')];
  delete require.cache[require.resolve('../src/commands/auth')];
  const auth = require('../src/commands/auth');
  let challenge = null;
  const deps = {
    openBrowser: async (loginUrl) => {
      const u = new URL(loginUrl);
      const callback = new URL(u.searchParams.get('callback'));
      assert.equal(callback.pathname, '/aioson-auth/callback');
      assert.match(u.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/);
      challenge = u.searchParams.get('code_challenge');
      assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
      callback.searchParams.set('code', 'the-code');
      callback.searchParams.set('state', u.searchParams.get('state'));
      setTimeout(() => { fetch(callback.toString()).catch(() => {}); }, 10);
      return true;
    },
    fetch: async (url, init = {}) => {
      if (url.endsWith('/api/auth/cli/exchange')) {
        const body = JSON.parse(init.body);
        assert.equal(body.code, 'the-code');
        assert.equal(crypto.createHash('sha256').update(body.codeVerifier).digest('base64url'), challenge);
        return { ok: true, status: 200, json: async () => ({ ok: true, token: 'cli-token' }) };
      }
      if (url.endsWith('/api/me')) return { ok: true, status: 200, json: async () => ({ user: { username: 'ana' } }) };
      throw new Error(`unexpected ${url}`);
    },
    linkOutcomes: async ({ token }) => ({ linked: token === 'cli-token', line: null }),
    // Reaching paste mode is a failure of this test, never a wait on stdin.
    pasteLogin: async () => { throw new Error('the browser flow fell back to paste mode'); }
  };
  const t = (key) => key;
  const result = await auth.runAuthLogin({ args: [], options: { 'base-url': 'https://aioson.example' }, logger: { log() {} }, t, deps });
  assert.equal(result.ok, true);
  assert.equal(result.username, 'ana');
  assert.equal(result.outcomes_linked, true);
  const config = JSON.parse(fs.readFileSync(path.join(home, '.aioson', 'config.json'), 'utf8'));
  assert.equal(config.aiosonTokens['https://aioson.example'], 'cli-token');
});
