'use strict';

/**
 * auth:login in the browser — the three ways it used to end in "Timed out.
 * Please try again." with no way forward: the person cancels on the site,
 * the site refuses the code exchange, or the browser "opens" (cmd /c start
 * says it did) and never shows up. Each now lands in paste mode with a
 * sentence that says why, and the cancel page no longer reads "invalid state".
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The login is saved under the home: never the real one of whoever runs this.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-auth-fallback-home-'));
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
delete process.env.CI;
delete process.env.WSL_DISTRO_NAME;
delete process.env.WSL_INTEROP;
delete process.env.AIOSON_BASE_URL;

const auth = require('../src/commands/auth');
const { createTranslator } = require('../src/i18n');

const { t } = createTranslator('en');
const SITE = 'https://aioson.example';

function siteFetch({ exchange } = {}) {
  return async (url) => {
    if (url.endsWith('/api/auth/cli/exchange')) return exchange ? exchange() : { ok: true, status: 200, json: async () => ({ ok: true, token: 'browser-token' }) };
    if (url.endsWith('/api/me')) return { ok: true, status: 200, json: async () => ({ user: { username: 'ana' } }) };
    throw new Error(`unexpected ${url}`);
  };
}

async function login(deps) {
  const lines = [];
  let pasted = 0;
  const result = await auth.runAuthLogin({
    args: [],
    options: { 'base-url': SITE },
    logger: { log: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)) },
    t,
    deps: {
      browserTimeoutMs: 300,
      linkOutcomes: async () => null,
      pasteLogin: async () => { pasted += 1; return 'pasted-token'; },
      ...deps
    }
  });
  return { result, lines, pasted };
}

test('a cancel on the site lands in paste mode, and the browser page says it was cancelled', { timeout: 5000 }, async () => {
  let page = null;
  const { result, lines, pasted } = await login({
    fetch: siteFetch(),
    openBrowser: async (loginUrl) => {
      const u = new URL(loginUrl);
      const callback = new URL(u.searchParams.get('callback'));
      callback.searchParams.set('error', 'access_denied');
      callback.searchParams.set('state', u.searchParams.get('state'));
      setTimeout(() => { fetch(callback.toString()).then(async (r) => { page = { status: r.status, text: await r.text() }; }).catch(() => {}); }, 10);
      return true;
    }
  });
  assert.equal(pasted, 1);
  assert.equal(result.ok, true);
  assert.ok(lines.some((l) => /cancel/i.test(l) && /--no-browser/.test(l)), lines.join('\n'));
  for (let i = 0; i < 50 && !page; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(page, 'the browser got an answer');
  assert.doesNotMatch(page.text, /State inválido/);
});

test('a refused code exchange lands in paste mode with the reason', { timeout: 5000 }, async () => {
  const { result, lines, pasted } = await login({
    fetch: siteFetch({ exchange: () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: 'server_error' }) }) }),
    openBrowser: async (loginUrl) => {
      const u = new URL(loginUrl);
      const callback = new URL(u.searchParams.get('callback'));
      callback.searchParams.set('code', 'the-code');
      callback.searchParams.set('state', u.searchParams.get('state'));
      setTimeout(() => { fetch(callback.toString()).catch(() => {}); }, 10);
      return true;
    }
  });
  assert.equal(pasted, 1);
  assert.equal(result.ok, true);
  assert.ok(lines.some((l) => /server_error/.test(l) && /--no-browser/.test(l)), lines.join('\n'));
});

test('a browser that "opened" and never answers lands in paste mode after the wait', { timeout: 5000 }, async () => {
  const { result, lines, pasted } = await login({ fetch: siteFetch(), openBrowser: async () => true });
  assert.equal(pasted, 1);
  assert.equal(result.ok, true);
  assert.ok(lines.some((l) => /--no-browser/.test(l)), lines.join('\n'));
});

test('the help of auth:login names the browser mode, --no-browser and --token in every locale', () => {
  for (const locale of ['en', 'pt-BR', 'es', 'fr']) {
    const usage = createTranslator(locale).t('cli.help_auth_login');
    assert.match(usage, /--no-browser/, locale);
    assert.match(usage, /--token/, locale);
  }
});
