'use strict';

const http = require('http');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');
const { readConfig, writeConfig, resolveSite, isLoopbackSite, DEFAULT_SITE_URL, CONFIG_DIR } = require('./config');

// `rejected`: o site respondeu 401/403 — leu o token e recusou (não é "offline").
async function fetchAuthMe(baseUrl, token, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`${baseUrl}/api/me`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(8000)
    });
    if (response.ok) {
      const data = await response.json();
      return { user: data.user || data, rejected: false };
    }
    return { user: null, rejected: response.status === 401 || response.status === 403 };
  } catch {
    // API unreachable
    return { user: null, rejected: false };
  }
}

// ─── Detectar ambiente sem browser ───────────────────────────────────────

function isHeadlessEnv() {
  // WSL2, SSH sem X11, CI
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  if (process.env.CI) return true;
  if (process.env.SSH_CLIENT && !process.env.DISPLAY) return true;
  return false;
}

function openBrowser(url) {
  return new Promise((resolve) => {
    // SF-project-14: only http(s) URLs may be opened, and they are passed as
    // a literal argv element so embedded shell metacharacters cannot escape.
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      resolve(false);
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      resolve(false);
      return;
    }
    const safeUrl = parsed.toString();
    const platform = process.platform;
    const command = platform === 'darwin' ? 'open'
                  : platform === 'win32'  ? 'cmd'
                                          : 'xdg-open';
    const args = platform === 'win32'
      ? ['/c', 'start', '', safeUrl]
      : [safeUrl];
    try {
      const child = spawn(command, args, { stdio: 'ignore', detached: true });
      let settled = false;
      const settle = (ok) => { if (!settled) { settled = true; resolve(ok); } };
      child.on('error', () => settle(false));
      child.on('spawn', () => settle(true));
      child.unref();
      setTimeout(() => settle(true), 5000);
    } catch {
      resolve(false);
    }
  });
}

// ─── Fluxo A: callback local com PKCE (Mac/Windows nativos) ───────────────
//
// O site só aceita o retorno em /aioson-auth/callback, com `state` e um
// `code_challenge` PKCE, e devolve `?code=` (nunca o token na URL): o código
// vira token em POST /api/auth/cli/exchange com o `codeVerifier`. A CLI
// mandava /callback sem desafio e esperava `?token=`, então o modo navegador
// nunca completava — só o modo colar funcionava.

const CALLBACK_PATH = '/aioson-auth/callback';
const BROWSER_TIMEOUT_MS = 120_000;
const HTML_HEADERS = { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' };

/** state + PKCE pair in the shapes the site validates (base64url, 43 chars). */
function createBrowserGrant() {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  return {
    state: crypto.randomBytes(32).toString('base64url'),
    codeVerifier,
    codeChallenge: crypto.createHash('sha256').update(codeVerifier).digest('base64url')
  };
}

function browserLoginUrl(baseUrl, port, grant) {
  const params = new URLSearchParams({
    callback: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    state: grant.state,
    code_challenge: grant.codeChallenge
  });
  return `${baseUrl}/auth/cli?${params.toString()}`;
}

async function exchangeBrowserCode(baseUrl, code, codeVerifier, fetchImpl = fetch) {
  const response = await fetchImpl(`${baseUrl}/api/auth/cli/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ code, codeVerifier }),
    signal: AbortSignal.timeout(10000)
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data || data.ok !== true || typeof data.token !== 'string' || !data.token) {
    throw new Error(`exchange refused (${response.status}${data && data.error ? ` ${data.error}` : ''})`);
  }
  return data.token;
}

function listenLoopback() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/** A browser login that ended without a token; `reason` says why, for the paste fallback. */
function browserEnd(reason, message) {
  const error = new Error(message);
  error.browserEnd = reason;
  return error;
}

/**
 * Waits for the site's redirect to the loopback callback, exchanges the code
 * BEFORE answering the browser (so the page says the truth), resolves the token.
 * Rejects with `browserEnd` set when the person cancelled on the site
 * (`?error=` with the right state), the site refused the code, or nothing
 * came back in time: the caller falls back to paste mode.
 */
function awaitBrowserToken(server, { baseUrl, grant, t, fetchImpl = fetch, timeoutMs = BROWSER_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, token) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      server.close();
      if (error) reject(error); else resolve(token);
    };
    const timeout = setTimeout(() => finish(browserEnd('timeout', t('auth.browser_no_answer', { seconds: Math.round(timeoutMs / 1000) }))), timeoutMs);
    server.on('request', async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== CALLBACK_PATH || settled) { res.writeHead(404); res.end(); return; }
      const code = url.searchParams.get('code');
      const stateOk = url.searchParams.get('state') === grant.state;
      // The site's own redirect saying the person cancelled (or the site
      // could not log them in): the wait ends here, the page says so.
      if (stateOk && url.searchParams.get('error')) {
        res.writeHead(200, HTML_HEADERS);
        res.end(htmlPage('Login cancelado', 'O login foi cancelado no site. Pode fechar esta aba: o terminal oferece colar o token.', false));
        finish(browserEnd('cancelled', t('auth.browser_cancelled', { error: String(url.searchParams.get('error')).slice(0, 60) })));
        return;
      }
      // A request that is not the site's redirect (wrong state, no code) is
      // refused without ending the wait: any page could hit the loopback port.
      if (!stateOk || !code) {
        res.writeHead(400, HTML_HEADERS);
        res.end(htmlPage('Erro', 'State inválido ou código ausente.', false));
        return;
      }
      try {
        const token = await exchangeBrowserCode(baseUrl, code, grant.codeVerifier, fetchImpl);
        res.writeHead(200, HTML_HEADERS);
        res.end(htmlPage('Autenticado!', 'Login realizado. Pode fechar esta aba e voltar ao terminal.', true));
        finish(null, token);
      } catch (error) {
        res.writeHead(502, HTML_HEADERS);
        res.end(htmlPage('Erro', 'O site não confirmou o login. Pode fechar esta aba: o terminal oferece colar o token.', false));
        finish(browserEnd('exchange_refused', error.message));
      }
    });
  });
}

/** Fluxo A completo; null quando o navegador não abriu (o chamador cai no modo colar). */
async function browserLogin(baseUrl, logger, t, deps) {
  let server;
  try { server = await listenLoopback(); } catch { return null; }
  const grant = createBrowserGrant();
  const loginUrl = browserLoginUrl(baseUrl, server.address().port, grant);
  const opened = await deps.openBrowser(loginUrl);
  if (!opened) { server.close(); return null; }
  logger.log(t('auth.browser_opening'));
  // `start` reports success even when no browser shows up: the address stays copyable.
  logger.log(`  ${loginUrl}`);
  logger.log(t('auth.browser_waiting'));
  return awaitBrowserToken(server, { baseUrl, grant, t, fetchImpl: deps.fetch, timeoutMs: deps.browserTimeoutMs || BROWSER_TIMEOUT_MS });
}

// ─── Fluxo B: paste — CLI mostra URL, usuário cola o token ───────────────

async function pasteLogin(baseUrl, logger, t) {
  const state = crypto.randomBytes(16).toString('hex');
  const loginUrl = `${baseUrl}/auth/cli?state=${state}`;

  logger.log('');
  logger.log(t('auth.paste_open_browser'));
  logger.log('');
  logger.log(`  ${loginUrl}`);
  logger.log('');
  logger.log(t('auth.paste_instruction'));
  logger.log('');

  // Tentar abrir browser automaticamente (ignora falha)
  openBrowser(loginUrl).catch(() => {});

  // Aguardar input do usuário; stdin fechado (sem terminal) termina sem token.
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const token = await new Promise((resolve) => {
    let answered = false;
    rl.once('close', () => { if (!answered) resolve(''); });
    rl.question(`${t('auth.paste_token_prompt')} `, (answer) => {
      answered = true;
      rl.close();
      resolve(answer.trim());
    });
  });

  if (!token) throw new Error(t('auth.paste_no_token'));
  return token;
}

// ─── Login principal ──────────────────────────────────────────────────────

async function obtainToken(baseUrl, options, logger, t, deps) {
  const headless = isHeadlessEnv() || options['no-browser'];
  if (!headless) {
    // Fluxo A: callback local com PKCE. Navegador que não abre, cancelamento
    // no site, troca recusada ou navegador que nunca responde: modo colar,
    // dizendo por quê (nunca "tente de novo", que repetiria o mesmo caminho).
    try {
      const token = await browserLogin(baseUrl, logger, t, deps);
      if (token) return token;
    } catch (error) {
      if (!error || !error.browserEnd) throw error;
      logger.log('');
      logger.log(t('auth.browser_fallback_paste', { reason: error.message }));
    }
  }
  return deps.pasteLogin(baseUrl, logger, t);
}

/**
 * `deps` is the seam the tests use (openBrowser, fetch, pasteLogin, linkOutcomes);
 * the CLI passes none.
 */
async function runAuthLogin({ args, options, logger, t, deps: injected = {} }) {
  const deps = { openBrowser, fetch: (...a) => fetch(...a), pasteLogin, linkOutcomes: linkOutcomeInstall, ...injected };
  const config = await readConfig();
  const site = resolveSite(config, options, t);
  const baseUrl = site.baseUrl;

  let token = String(options.token || '').trim();
  if (!token) {
    try {
      token = await obtainToken(baseUrl, options, logger, t, deps);
    } catch (err) {
      logger.log(t('auth.browser_failed', { error: err.message }));
      return { ok: false, error: { code: 'login_failed' } };
    }
  }

  logger.log('');
  logger.log(t('auth.login_verifying'));
  const { user, rejected } = await fetchAuthMe(baseUrl, token, deps.fetch);
  // 401/403: o site recusou o token. Salvar trocaria um login bom por um que não
  // vale (ex.: o token de outro site); outras falhas seguem "não deu para verificar".
  if (rejected) {
    logger.log(t('auth.login_rejected', { url: baseUrl }));
    return { ok: false, error: { code: 'token_rejected' } };
  }

  await saveLogin(config, site, token, user, logger, t);
  // The install that shares outcomes (opt-in) joins this account. Best-effort.
  const outcomes = await deps.linkOutcomes({ baseUrl, token, fetchImpl: deps.fetch }).catch(() => null);
  if (outcomes && outcomes.line) logger.log(outcomes.line);
  return { ok: true, username: user?.username || null, ...(outcomes && outcomes.linked !== undefined ? { outcomes_linked: outcomes.linked } : {}) };
}

/** Links the outcome-sharing install to the account just logged in, when one exists. */
async function linkOutcomeInstall({ baseUrl, token, fetchImpl }) {
  const { linkInstall } = require('../lib/outcomes/share-client');
  return linkInstall({ baseUrl, token, fetchImpl });
}

// Cada site guarda o próprio token, e login nunca apaga outro login: antes de
// outro site virar o padrão, o token do padrão anterior fica sob o site dele.
// Login num site local não vira o padrão quando já existe login em outro site
// — senão o próximo publish "normal" iria para o site de desenvolvimento.
async function saveLogin(config, site, token, user, logger, t) {
  const { baseUrl, defaultBaseUrl } = site;
  const tokens = { ...(config.aiosonTokens && typeof config.aiosonTokens === 'object' ? config.aiosonTokens : {}) };
  if (config.aiosonToken && !tokens[defaultBaseUrl]) tokens[defaultBaseUrl] = config.aiosonToken;
  tokens[baseUrl] = token;
  config.aiosonTokens = tokens;
  const sideSite = isLoopbackSite(baseUrl) && Boolean(config.aiosonToken) && baseUrl !== defaultBaseUrl;
  if (!sideSite) {
    config.aiosonToken = token;
    if (baseUrl !== DEFAULT_SITE_URL) config.aiosonBaseUrl = baseUrl;
    else delete config.aiosonBaseUrl;
    if (user?.username) config.aiosonUsername = user.username;
  }
  await writeConfig(config);
  if (sideSite) logger.log(t('auth.login_side_site', { url: baseUrl, default: defaultBaseUrl }));
  logger.log(user?.username
    ? t('auth.login_ok', { username: user.username, path: CONFIG_DIR })
    : t('auth.login_saved', { path: CONFIG_DIR }));
}

async function runAuthLogout({ args, options, logger, t }) {
  const config = await readConfig();
  // Logout não manda nada pela rede: até o token de um login antigo em http:// sai.
  const site = resolveSite(config, options, t, { requireSecure: false });
  if (config.aiosonTokens) {
    delete config.aiosonTokens[site.baseUrl];
    if (Object.keys(config.aiosonTokens).length === 0) delete config.aiosonTokens;
  }
  if (site.isDefault) {
    delete config.aiosonToken;
    delete config.aiosonUsername;
  }
  await writeConfig(config);
  // Nomeia o site: com AIOSON_BASE_URL na sessão, o logout é só daquele site.
  logger.log(t('auth.logout_ok', { url: site.baseUrl }));
  return { ok: true };
}

async function runAuthStatus({ args, options, logger, t }) {
  const config = await readConfig();
  const { token, baseUrl } = resolveSite(config, options, t);

  if (!token) {
    logger.log(t('auth.status_not_authenticated'));
    logger.log(t('auth.login_hint'));
    return { ok: true, authenticated: false };
  }

  logger.log(t('auth.status_checking'));
  const { user } = await fetchAuthMe(baseUrl, token);

  if (user?.username) {
    logger.log(t('auth.status_ok', { username: user.username }));
    return { ok: true, authenticated: true, username: user.username, apiReachable: true };
  }

  const savedUsername = config.aiosonUsername || '?';
  logger.log(t('auth.status_token_offline', { username: savedUsername }));
  return { ok: true, authenticated: true, username: savedUsername, apiReachable: false };
}

function htmlPage(title, message, success) {
  const color = success ? '#22c55e' : '#ef4444';
  const icon = success ? '✓' : '✗';
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><title>AIOSON CLI — ${title}</title>
<style>body{margin:0;font-family:system-ui,sans-serif;background:#0f1117;color:#e8eaf0;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center}
.card{background:#1a1d27;border:1px solid #2e334d;border-radius:14px;padding:40px 48px;max-width:420px}
.icon{font-size:40px;margin-bottom:16px;color:${color}}h1{font-size:22px;font-weight:700;margin:0 0 10px}p{color:#9ca3af;margin:0;line-height:1.6}</style>
</head><body><div class="card"><div class="icon">${icon}</div><h1>${title}</h1><p>${message}</p></div></body></html>`;
}

module.exports = { runAuthLogin, runAuthLogout, runAuthStatus, createBrowserGrant, browserLoginUrl, CALLBACK_PATH };
