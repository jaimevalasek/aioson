'use strict';

/**
 * Sharing outcomes — the defects an independent review reproduced against the
 * first version of the send, each replayed in the state that exposed it:
 *   - a queue above ~34 deliveries never left (one batch over 64 KiB, forever);
 *   - one bad entry (non-idempotent comment, impossible date, `null` file,
 *     id that is not the file name) blocked or repeated every send;
 *   - comments were capped by code points, the server counts UTF-16 units;
 *   - the preview was in the project's language, the send always in pt-BR;
 *   - a deletion on the site did not stop this machine from re-creating it;
 *   - turning sharing off did not stop a sender already running;
 *   - the secret file was briefly readable by others.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const share = require('../src/lib/outcomes/share');
const { scrubComment, TEXT_MAX } = require('../src/lib/outcomes/scrub');
const { toDelivery, lintPayload, deliveryErrors, batchDeliveries, MAX_BYTES } = require('../src/lib/outcomes/share-payload');
const { sendOutbox } = require('../src/lib/outcomes/share-client');

const NO_ENV = {};
// The site the person consented to: every send goes there (a send to any
// other address is refused, so the tests consent to the test site).
const SITE = 'https://x.test';

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function record(feature, extra = {}) {
  const practices = Object.fromEntries(['visual_inputs', 'document_inputs', 'data_inputs', 'identity_from_references', 'prototype_approved', 'visual_directions', 'prd_reviewed', 'phased_plan', 'runtime_proven', 'browser_walkthrough', 'shakedown', 'decisions_recorded', 'tests_reported', 'project_rules'].map((id, i) => [id, i % 2 === 0]));
  return {
    schema: 1, feature, kind: 'feature', classification: 'MEDIUM', verdict: 'PASS', closed_at: '2026-11-27T12:00:00.000Z',
    aioson_version: '1.85.0', catalog_version: 1, shape: 'single-dev', autopilot: false, practices,
    outcome: { first_pass: true, fail_cycles: 0, findings_critical: 0, findings_high: 1, findings_medium: 2, findings_low: 3, tokens: 1234, duration_hours: 3.5, gate_reds: 0 },
    feedback: { rating: 4, good: 'O protótipo ajudou bastante na tela', bad: 'Demorou um pouco no QA', answered_at: '2026-11-27T13:00:00.000Z' },
    ...extra
  };
}

function homeWithQueue(n, extraFor = () => ({})) {
  const home = tmp('aioson-share-fix-home-');
  const dir = tmp('aioson-share-fix-proj-');
  share.setSharing({ choice: 'on', home, locale: 'en', site: SITE });
  const secret = share.readSharing(home).install_secret;
  for (let i = 0; i < n; i += 1) share.enqueue(toDelivery(record(`feature-${i}`, extraFor(i)), share.deliveryId(secret, dir, `feature-${i}`)), home);
  return home;
}

function okServer(calls, { linked = false, respond } = {}) {
  return async (url, init) => {
    calls.push({ url, init });
    if (respond) return respond(url, init, calls.length);
    return { ok: true, status: 200, json: async () => ({ ok: true, accepted: 1, duplicate: false, linked }) };
  };
}

test('a large queue leaves in batches that each fit the limits, and every delivery goes', async () => {
  const home = homeWithQueue(80);
  const calls = [];
  const result = await sendOutbox({ home, env: NO_ENV, baseUrl: 'https://x.test', fetchImpl: okServer(calls) });
  assert.equal(result.sent, 80);
  assert.ok(calls.length >= 2, `${calls.length} batches`);
  for (const call of calls) {
    assert.ok(Buffer.byteLength(call.init.body) <= MAX_BYTES);
    assert.equal(lintPayload(call.init.body).ok, true);
  }
  assert.equal(share.readOutbox(home).length, 0);
});

test('a bad entry is set aside and never blocks or repeats the rest', async () => {
  const home = homeWithQueue(3);
  const box = share.outboxDir(home);
  fs.writeFileSync(path.join(box, `${'a'.repeat(24)}.json`), 'null');
  const valid = share.readOutbox(home)[0];
  fs.writeFileSync(path.join(box, `${'b'.repeat(24)}.json`), JSON.stringify(valid));
  fs.writeFileSync(path.join(box, `${'c'.repeat(24)}.json`), JSON.stringify({ ...valid, id: 'c'.repeat(24), closed_on: '2026-02-30' }));
  const calls = [];
  const result = await sendOutbox({ home, env: NO_ENV, baseUrl: 'https://x.test', fetchImpl: okServer(calls) });
  assert.equal(result.sent, 3);
  assert.equal(result.dropped, 1, 'the impossible date is set aside');
  assert.equal(share.readOutbox(home).length, 0, 'the null file and the id/name mismatch are gone too');
  assert.match(deliveryErrors({ ...valid, closed_on: '2026-02-30' }).join(), /closed_on/);
});

test('a delivery the server refuses by index is set aside and the rest still go', async () => {
  const home = homeWithQueue(3);
  const calls = [];
  const respond = (url, init, n) => (n === 1
    ? { ok: false, status: 400, json: async () => ({ ok: false, error: 'invalid_payload', issues: ['deliveries.1.feedback.good'] }) }
    : { ok: true, status: 200, json: async () => ({ ok: true, accepted: 2, duplicate: false, linked: false }) });
  const result = await sendOutbox({ home, env: NO_ENV, baseUrl: 'https://x.test', fetchImpl: okServer(calls, { respond }) });
  assert.deepEqual([result.sent, result.dropped, calls.length], [2, 1, 2]);
});

test('every comment is a fixed point of the scrub and fits in UTF-16 units', () => {
  for (const input of [`${'a'.repeat(493)} abc.company rocks`, 'localhostlocalhost', '🚀'.repeat(400), `${'é'.repeat(498)} www.x.com`]) {
    const once = scrubComment(input);
    assert.equal(scrubComment(once), once, JSON.stringify(input).slice(0, 40));
    assert.ok(once.length <= TEXT_MAX, `${once.length} units`);
    assert.ok(!/[\ud800-\udbff]$/.test(once.replace(/…$/, '')), 'no half surrogate pair');
  }
});

test('the queue is sent in the language the person consented in', async () => {
  const home = homeWithQueue(1);
  const calls = [];
  await sendOutbox({ home, env: NO_ENV, baseUrl: 'https://x.test', fetchImpl: okServer(calls) });
  assert.match(calls[0].init.body, /^# aioson: shared results/);
});

test('a deletion on the site (410) forgets the install here and stops sending', async () => {
  const home = homeWithQueue(2);
  const calls = [];
  const respond = () => ({ ok: false, status: 410, json: async () => ({ ok: false, error: 'install_deleted' }) });
  const result = await sendOutbox({ home, env: NO_ENV, baseUrl: 'https://x.test', fetchImpl: okServer(calls, { respond }) });
  assert.equal(result.reason, 'install_deleted');
  const s = share.readSharing(home);
  assert.deepEqual([s.state, s.install_id, share.readOutbox(home).length], ['never', undefined, 0]);
});

test('turning sharing off stops a sender between batches', async () => {
  const home = homeWithQueue(80);
  const calls = [];
  const respond = () => {
    share.setSharing({ choice: 'off', home });
    return { ok: true, status: 200, json: async () => ({ ok: true, accepted: 1, duplicate: false, linked: false }) };
  };
  const result = await sendOutbox({ home, env: NO_ENV, baseUrl: 'https://x.test', fetchImpl: okServer(calls, { respond }) });
  assert.equal(calls.length, 1, 'no batch after the person said off');
  assert.equal(result.reason, 'not_shared');
});

test('the server\'s "linked" keeps the local flag true to it, and a send never relinks', async () => {
  // A login on the consented site in the home the sender is given: the
  // result must not depend on the real ~/.aioson/config.json of whoever runs
  // the suite (it used to: a login there made the sender relink).
  const home = homeWithQueue(1);
  fs.writeFileSync(path.join(home, '.aioson', 'config.json'), JSON.stringify({ aiosonBaseUrl: SITE, aiosonToken: 'synthetic-token' }));
  await sendOutbox({ home, env: NO_ENV, baseUrl: SITE, fetchImpl: okServer([], { linked: true }) });
  assert.ok(share.readSharing(home).linked_at);
  share.enqueue(share.readOutbox(home)[0] || toDelivery(record('again'), 'd'.repeat(24)), home);
  const calls = [];
  await sendOutbox({ home, env: NO_ENV, baseUrl: SITE, fetchImpl: okServer(calls, { linked: false }) });
  assert.equal(share.readSharing(home).linked_at, null, 'unlinked on the site, unlinked here');
  assert.ok(!calls.some((c) => c.url.endsWith('/api/outcomes/v1/link')), 'the member\'s unlink is never undone by a send');
});

test('the batches never mix more than the limit, in order', () => {
  const deliveries = Array.from({ length: 450 }, (_, i) => toDelivery(record(`f-${i}`, { feedback: undefined }), i.toString(16).padStart(24, '0')));
  const batches = batchDeliveries(deliveries, { now: 0 });
  assert.deepEqual(batches.map((b) => b.payload.deliveries.length).reduce((a, n) => a + n, 0), 450);
  assert.ok(batches.every((b) => b.payload.deliveries.length <= 200 && Buffer.byteLength(b.markdown) <= MAX_BYTES));
  assert.equal(batches[0].payload.deliveries[0].id, deliveries[0].id);
});

test('the secret file is owner-only from its creation (POSIX)', { skip: process.platform === 'win32' }, () => {
  const home = tmp('aioson-share-fix-home-');
  share.setSharing({ choice: 'on', home });
  assert.equal(fs.statSync(share.sharingPath(home)).mode & 0o777, 0o600);
});
