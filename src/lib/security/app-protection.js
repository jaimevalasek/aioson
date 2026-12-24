'use strict';

/**
 * App protection — what the security baseline asks of a delivered application,
 * read from its code. Lexical and build-free, in two halves:
 *
 *   findInsecurePatterns  one file at a time: something written that opens a hole
 *   findMissingProtection the whole tree: something the application never does
 *
 * Severity follows proof. HIGH is a hole the text alone proves; MED is a signal
 * a reader settles (the protection may live outside the repository, the value
 * may be guarded elsewhere). Every finding names its `SEC-SBD` control.
 *
 * A missing protection is reported only when NOTHING in the tree mentions it:
 * a false negative is cheaper than a finding that teaches everyone to ignore it.
 */

const path = require('node:path');

const CATEGORY = 'APP_PROTECTION';
const SNIPPET_MAX = 120;
const HITS_PER_FILE = 20;

// Code nobody serves to a customer: it neither opens a hole nor closes one.
const NOT_SHIPPED = new RegExp([
  String.raw`(?:^|/)(?:__tests__|__mocks__|tests?|specs?|e2e|cypress|fixtures?|mocks?|examples?|samples?|spikes?|prototypes?|scripts|docs?)/`,
  String.raw`(?:^|/)(?:\.[^/]+|dist-[^/]+|test-results|playwright-report)/`,
  String.raw`\.(?:test|spec|stories|d)\.[^/]+$|(?:^|/)dev[-_]?server\.[^/]+$`,
  String.raw`(?:^|/)test_[^/]+\.py$|_test\.py$|Test\.php$`
].join('|'), 'i');

const isShipped = (rel) => !NOT_SHIPPED.test(rel);

// Whole-line comments become blank lines, so positions still point at the file.
const blank = (match) => match.replace(/[^\n]/g, ' ');
const BLOCK_START = /^[ \t]*\{?[ \t]*\/\*/gm;

function withoutBlockComments(text) {
  const kept = [];
  let from = 0;
  BLOCK_START.lastIndex = 0;
  for (let open = BLOCK_START.exec(text); open; open = BLOCK_START.exec(text)) {
    const close = text.indexOf('*/', open.index);
    if (close === -1) break;
    kept.push(text.slice(from, open.index), blank(text.slice(open.index, close + 2)));
    from = close + 2;
    BLOCK_START.lastIndex = from;
  }
  return kept.join('') + text.slice(from);
}

const withoutComments = (text) => withoutBlockComments(text).replace(/^[ \t]*(?:\/\/|#(?!\[)).*$/gm, blank);

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

// ─── reading a call ──────────────────────────────────────────────────────────

const CLOSERS = { '(': ')', '[': ']', '{': '}' };
const CALL_MAX = 2000;

function endOfString(text, start) {
  for (let i = start + 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === text[start]) return i;
  }
  return text.length;
}

/** The top-level arguments of the call whose `(` is at `open`; null when it does not close nearby. */
function callArguments(source, open) {
  const text = source.slice(0, open + CALL_MAX);
  const args = [];
  const pending = [')'];
  let start = open + 1;
  for (let i = open + 1; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"' || char === "'" || char === '`') i = endOfString(text, i);
    else if (CLOSERS[char]) pending.push(CLOSERS[char]);
    else if (char === pending[pending.length - 1]) {
      pending.pop();
      if (pending.length === 0) return [...args, text.slice(start, i)].map((arg) => arg.trim()).filter(Boolean);
    } else if (char === ',' && pending.length === 1) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return null;
}

// ─── patterns that open a hole ───────────────────────────────────────────────
//
// Every open-ended span below is bounded: these run on whatever file a project
// holds, on every edit, and one malformed bundle must not hold a session.

const SECRET_NAME = String.raw`\w*(?:SECRET|SECRET_KEY|PRIVATE_KEY|JWT_KEY|PASSWORD|TOKEN|API_KEY|ENCRYPTION_KEY)`;
const REQUEST_VALUE = String.raw`(?:req|request|ctx|c\.req|event)\.(?:query|body|params?|searchParams)`;
const JS_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/i;

const all = (re) => (text) => [...text.matchAll(re)].map((match) => ({ index: match.index, subject: match[1] || match[0] }));

// `VITE_ENABLE_PASSWORD` is a switch, not a password.
const PUBLIC_SECRET = /\b((?:VITE|NEXT_PUBLIC|NUXT_PUBLIC|REACT_APP|EXPO_PUBLIC|GATSBY)_\w*(?:SECRET|SECRET_KEY|PRIVATE_KEY|PASSWORD|SERVICE_ROLE|SERVICE_ROLE_KEY|DATABASE_URL))\b/g;
const SWITCH_NAME = /_(?:ENABLED?|DISABLED?|SHOW|HIDE|ALLOW|REQUIRED?|HAS|USE)_/;
const findPublicSecrets = (text) => all(PUBLIC_SECRET)(text).filter(({ subject }) => !SWITCH_NAME.test(subject));

const SQL_FROM_REQUEST = [
  // JS: a template or a concatenation, never the parameter array beside it.
  new RegExp(String.raw`\b(?:\$?(?:query|execute)(?:RawUnsafe)?|raw|\w{1,40}Raw)\s{0,4}(?:<[^>()]{0,120}>)?\(\s{0,40}` + '`' + String.raw`[^` + '`' + String.raw`]{0,2000}?\$\{\s{0,8}${REQUEST_VALUE}`, 'g'),
  new RegExp(String.raw`\b(?:\$?(?:query|execute)(?:RawUnsafe)?|raw|\w{1,40}Raw)\s{0,4}(?:<[^>()]{0,120}>)?\(\s{0,40}['"][^)\[{]{0,400}?\+\s{0,8}${REQUEST_VALUE}`, 'g'),
  /(?:DB::(?:raw|select|statement|update|delete|insert)|\b\w{1,40}Raw)\(\s{0,40}"[^"]{0,1000}?\{?\$request->/g,
  /\bexecute\(\s{0,40}f["'][^"']{0,1000}?\{\s{0,8}request\./g
];
const findSqlFromRequest = (text) => SQL_FROM_REQUEST.flatMap((re) => all(re)(text).map(({ index }) => ({ index, subject: 'sql' })));

const REFLECTS_ORIGIN = /\borigin\s*:\s*(?:true\b|\(\s*\w+\s*,\s*(\w+)\s*\)\s*=>\s*\1\(\s*null\s*,\s*true\s*\))/;
function findOpenCredentialedCors(text) {
  const calls = all(/\b(?:cors|enableCors|fastifyCors)\s{0,4}[(,]\s{0,40}(\{[^}]{0,600}\})/gi)(text)
    .filter(({ subject }) => /\bcredentials\s*:\s*true\b/.test(subject) && REFLECTS_ORIGIN.test(subject));
  const laravel = all(/'allowed_origins'\s*=>\s*\[\s*'\*'\s*\][\s\S]{0,3000}?'supports_credentials'\s*=>\s*true/g)(text);
  return [...calls, ...laravel].map(({ index }) => ({ index, subject: 'cors' }));
}

const SECRET_FALLBACK = [
  new RegExp(String.raw`\bprocess\.env\.(${SECRET_NAME})\s*(?:\|\||\?\?)\s*(['"` + '`' + String.raw`])([^'"` + '`' + String.raw`\n]{3,})\2`, 'g'),
  new RegExp(String.raw`\b(${SECRET_NAME})\s*:\s*z\.[^,;\n]{0,200}?\.default\(\s*(['"])([^'"\n]{3,})\2`, 'g'),
  new RegExp(String.raw`(?:os\.getenv|os\.environ\.get|\benv)\(\s*['"](${SECRET_NAME})['"]\s*,\s*(['"])([^'"\n]{3,})\2`, 'g')
];
function findSecretFallbacks(text) {
  // Comparing against the same value, or throwing when the variable is absent,
  // is how a start refuses to run on it.
  const isRequired = (name) => new RegExp(String.raw`![\w.]{0,60}\b${name}\b[^;\n]{0,80}\bthrow\b`).test(text);
  const isRefused = (value) => new RegExp(String.raw`[!=]==?\s*['"]${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`).test(text);
  return SECRET_FALLBACK.flatMap((re) => [...text.matchAll(re)])
    .filter((match) => !isRefused(match[3]) && !isRequired(match[1]))
    .map((match) => ({ index: match.index, subject: match[1], secret: match[3] }));
}

const CREDENTIAL_KEY = /token|jwt|api_?key|passw|senha|credential/i;
const HARMLESS_KEY = /csrf|xsrf|design|theme|push|fcm|expires?|count/i;
const findStoredCredentials = (text) => all(/\b(?:localStorage|sessionStorage)\.setItem\(\s{0,40}([^,\n]{1,200}),/g)(text)
  .filter(({ subject }) => CREDENTIAL_KEY.test(subject) && !HARMLESS_KEY.test(subject));

const SESSION_COOKIE = /sess|\bsid\b|_sid\b|token|auth|jwt/i;
const COOKIE_CALL = /\b(?:res|response|reply)\s*\.\s*(?:cookie|setCookie)\s*\(|\b(?:cookieStore|cookies\(\)\)?)\s*\.\s*set\s*\(|(?<![.\w])setCookie\s*\(/g;
function lacksHttpOnly([name, , options]) {
  if (!SESSION_COOKIE.test(name) || HARMLESS_KEY.test(name)) return false;
  if (options === undefined) return true;
  return options.startsWith('{') && !/\bhttpOnly\b|\.\.\./.test(options);
}
function findReadableSessionCookies(text) {
  return [...text.matchAll(COOKIE_CALL)].flatMap((match) => {
    const args = callArguments(text, match.index + match[0].length - 1);
    // Hono passes the request context before the name.
    const own = args && /^(?:c|ctx|context|event)$/.test(args[0]) ? args.slice(1) : args;
    return own && own.length >= 2 && lacksHttpOnly(own) ? [{ index: match.index, subject: own[0] }] : [];
  });
}

const BODY_INTO_RECORD = [
  /\bdata\s*:\s*(?:\{\s*\.\.\.\s*)?(?:req|request|ctx\.request)\.body\b/g,
  /\bdata\s*:\s*(?:\{\s*\.\.\.\s*)?\(?\s*await\s+(?:req|request|c\.req)\.json\(\)/g,
  /(?:::create|->(?:update|fill|forceFill|create))\(\s*(?:\$request|request\(\))->all\(\)/g
];
const findBodyIntoRecord = (text) => BODY_INTO_RECORD.flatMap((re) => all(re)(text));

const RECORD_BY_CLIENT_ID = new RegExp(String.raw`\b(?:findUnique|findFirst|findUniqueOrThrow|findFirstOrThrow|update|delete|updateMany|deleteMany)\(\s*\{\s*where\s*:\s*\{\s*id\s*:\s*(?:(?:Number|parseInt|String|BigInt)\(\s*)?${REQUEST_VALUE}[^,{}]*\}`, 'g');

const CACHED_API = [
  /\burlPattern\s*:[^\n]{0,120}?\bapi\b[^}]{0,120}?\bhandler\s*:\s*['"](?:NetworkFirst|CacheFirst|StaleWhileRevalidate|CacheOnly)['"]/g,
  /\bregisterRoute\([^;]{0,120}?\bapi\b[^;]{0,120}?new\s+(?:NetworkFirst|CacheFirst|StaleWhileRevalidate|CacheOnly)\b/g
];
const findCachedApi = (text) => CACHED_API.flatMap((re) => all(re)(text).map(({ index }) => ({ index, subject: 'api-cache' })));

const PATTERNS = Object.freeze([
  {
    id: 'public-secret', control: 'SEC-SBD-05', severity: 'HIGH', find: findPublicSecrets,
    message: ({ subject }) => `\`${subject}\` has a prefix the bundler ships to every browser: a secret under it is public. Read it only on the server, under a name without the prefix, and replace the value already published`
  },
  {
    id: 'sql-from-request', control: 'SEC-SBD-01', severity: 'HIGH', find: findSqlFromRequest,
    message: () => 'a request value is written into the SQL text: pass it as a query parameter'
  },
  {
    id: 'credentialed-cors', control: 'SEC-SBD-09', severity: 'HIGH', find: findOpenCredentialedCors,
    message: () => 'CORS accepts any origin with credentials: any site a signed-in person opens can act as them. List the origins that belong to this product'
  },
  {
    id: 'secret-fallback', control: 'SEC-SBD-05', severity: 'MED', find: findSecretFallbacks,
    message: ({ subject }) => `without \`${subject}\` in the environment the app runs on a value written in the code: stop the start with a named error instead`
  },
  {
    id: 'stored-credential', control: 'SEC-SBD-12', severity: 'MED', only: JS_FILE, find: findStoredCredentials,
    message: () => 'a credential in web storage is readable by any script on the page: keep the session in an HttpOnly cookie, or record why this client cannot'
  },
  {
    id: 'readable-session-cookie', control: 'SEC-SBD-10', severity: 'MED', only: JS_FILE, find: findReadableSessionCookies,
    message: () => 'a session cookie set without `httpOnly`: declare httpOnly, secure and sameSite'
  },
  {
    id: 'body-into-record', control: 'SEC-SBD-11', severity: 'MED', find: findBodyIntoRecord,
    message: () => 'the request body goes whole into the record: whoever calls can also set owner, role, price or status. Write only the fields a schema allows'
  },
  {
    id: 'record-by-client-id', control: 'SEC-SBD-03', severity: 'MED', only: JS_FILE, find: all(RECORD_BY_CLIENT_ID),
    message: () => 'a record reached only by the id the client sent: add its owner or company to the `where`, or show where that is checked'
  },
  {
    id: 'cached-api', control: 'SEC-SBD-12', severity: 'MED', only: JS_FILE, find: findCachedApi,
    message: () => 'the service worker keeps API answers on the device: they outlive sign-out and reach the next person on it. Cache only the app shell, or clear them at sign-out'
  }
]);

function snippetAt(lines, line, secret) {
  const text = String(lines[line - 1] || '').trim();
  // The report is a file git may track: it never repeats the value it found.
  return (secret ? text.split(secret).join('…') : text).slice(0, SNIPPET_MAX);
}

function toFinding(check, hit, rel, lines, line) {
  return {
    category: CATEGORY,
    severity: check.severity,
    control: check.control,
    message: `${check.control}: ${check.message(hit)}`,
    file: rel,
    line,
    token: `${check.id}:${String(hit.subject).replace(/\s+/g, ' ').slice(0, 60)}`,
    snippet: snippetAt(lines, line, hit.secret)
  };
}

/** @param {{ files: Array<{ rel: string, lines: string[] }> }} input */
function findInsecurePatterns({ files }) {
  return files.filter(({ rel }) => isShipped(rel)).flatMap(({ rel, lines }) => {
    const text = withoutComments(lines.join('\n'));
    return PATTERNS.filter((check) => !check.only || check.only.test(rel))
      .flatMap((check) => check.find(text).slice(0, HITS_PER_FILE).map((hit) => toFinding(check, hit, rel, lines, lineOf(text, hit.index))));
  });
}

// ─── protections the application never has ───────────────────────────────────

const MANIFEST = /(?:^|\/)(?:package\.json|composer\.json|requirements[^/]*\.txt|pyproject\.toml)$/i;
// What may answer for the application without being its code.
const DELIVERY_FILE = /(?:^|\/)(?:Caddyfile|_headers|Dockerfile[^/]*|vercel\.json|netlify\.toml|firebase\.json|staticwebapp\.config\.json)$|\.(?:conf|ya?ml)$/i;
const PROTECTION_EXTS = Object.freeze(['.json', '.toml', '.txt', '.conf', '.yml', '.yaml', '']);

// Stacks that send no protection header on their own. Django and Rails do.
const BARE_SERVER = /"(?:express|fastify|koa|hono|polka|restify|@nestjs\/core|next|nuxt|laravel\/framework|slim\/slim)"\s*:|^\s*["']?(?:fastapi|flask)\b/im;
const BROWSER_UI = /"(?:react|react-dom|preact|vue|svelte|solid-js|@angular\/core|next|nuxt)"\s*:/;
const SERVER_START = /\b(?:express|[Ff]astify)\(|\bnew\s+(?:Hono|Koa)\b|\bNestFactory\.create\b|\b(?:FastAPI|Flask)\(/;

const HEADERS = /helmet|secure_?headers|security_?headers|nuxt-security|talisman|frame-ancestors|x-frame-options/i;
const POLICY = /content-security-policy/i;
const POLICY_HOME = /(?:^|\/)(?:next|nuxt|vite|svelte)\.config\.|(?:^|\/)(?:middleware|proxy)\.[cm]?[jt]s$|(?:^|\/)(?:index|app)\.html$/i;

const LOGIN_ROUTE = /['"`][\w/:.-]*\/(?:login|log-in|signin|sign-in|entrar|token)['"`]/i;
const PASSWORD_CHECK = /verify_?password|compare_?password|check_password|password_verify|bcrypt|argon2|scrypt|Hash::check|Auth::attempt/i;
const ATTEMPT_LIMIT = /rate_?-?limit|throttl|lockout|locked_?until|too_?many|attempts|tentativas|slow_?down|turnstile|captcha|\b429\b/i;

const WEBHOOK_ROUTE = /(?:\.(?:post|all)|Route::(?:post|any))\(\s{0,40}['"`][^'"`]{0,200}?webhook/i;
const WEBHOOK_FILE = /webhooks?\/(?:[^/]+\/)*route\.[cm]?[jt]s$/i;
const SENDER_PROOF = /constructEvent|createHmac|hash_hmac|\bhmac\b|timingSafeEqual|signature|svix|webhook_?(?:secret|token|key)/i;

const MISSING = Object.freeze([
  {
    id: 'browser-headers', control: 'SEC-SBD-09',
    message: 'nothing in this project sets the browser protection headers: a policy for what the page may load and who may frame it (Content-Security-Policy with frame-ancestors), X-Content-Type-Options, Referrer-Policy and HSTS under HTTPS. Set them once at the server entry, naming any host that legitimately embeds the app, or say which proxy sends them',
    at(app) {
      if (!app.hasUi || app.mentions(HEADERS)) return null;
      const policy = app.files.some(({ rel, text }) => (POLICY_HOME.test(rel) || DELIVERY_FILE.test(rel)) && POLICY.test(text));
      return policy ? null : app.entry;
    }
  },
  {
    id: 'sign-in-limit', control: 'SEC-SBD-08',
    message: 'sign-in checks a password and nothing limits the attempts: refuse for a while after repeated failures, per account and per address',
    at: (app) => (app.mentions(PASSWORD_CHECK) && !app.mentions(ATTEMPT_LIMIT) ? app.where(LOGIN_ROUTE) : null)
  },
  {
    id: 'webhook-sender', control: 'SEC-SBD-10',
    message: 'a webhook is received and nothing proves who sent it: verify the provider signature over the raw body before acting on it',
    at(app) {
      if (app.mentions(SENDER_PROOF)) return null;
      const byFile = app.files.find(({ rel }) => WEBHOOK_FILE.test(rel));
      return app.where(WEBHOOK_ROUTE) || (byFile ? { file: byFile.rel, line: 1 } : null);
    }
  }
]);

const byLength = (a, b) => a.length - b.length;
const byDepth = (a, b) => a.rel.split('/').length - b.rel.split('/').length || a.rel.localeCompare(b.rel);

/** Null when the project has no server whose protections are its own to set. */
function readApplication(treePaths, read) {
  const shipped = treePaths.filter(isShipped);
  const manifests = shipped.filter((rel) => MANIFEST.test(rel)).map((rel) => read(rel) || '');
  if (!manifests.some((text) => BARE_SERVER.test(text))) return null;
  const files = shipped
    .filter((rel) => path.extname(rel) !== '' && !PROTECTION_EXTS.includes(path.extname(rel).toLowerCase()) || DELIVERY_FILE.test(rel))
    .map((rel) => ({ rel, text: withoutComments(read(rel) || '') }))
    .sort(byDepth);
  const where = (re) => {
    const file = files.find(({ text }) => re.test(text));
    return file ? { file: file.rel, line: lineOf(file.text, file.text.search(re)) } : null;
  };
  return {
    files,
    where,
    mentions: (re) => files.some(({ text }) => re.test(text)),
    hasUi: manifests.some((text) => BROWSER_UI.test(text)) || shipped.some((rel) => /(?:^|\/)index\.html$|(?:^|\/)resources\/views\//.test(rel)),
    entry: where(SERVER_START) || { file: shipped.find((rel) => /(?:^|\/)(?:next|nuxt)\.config\./.test(rel)) || shipped.filter((rel) => MANIFEST.test(rel)).sort(byLength)[0], line: 1 }
  };
}

/**
 * @param {{ targets: Array<{ rel: string }>, treePaths: string[], read: (rel: string) => string|null }} input
 *   `targets` are the files under check: a change that touches no shipped code
 *   is not asked about the application.
 */
function findMissingProtection({ targets, treePaths, read }) {
  if (!targets.some(({ rel }) => isShipped(rel))) return [];
  const app = readApplication(treePaths, read);
  if (!app) return [];
  return MISSING.flatMap((check) => {
    const at = check.at(app);
    if (!at) return [];
    return [{
      category: CATEGORY,
      severity: 'MED',
      control: check.control,
      message: `${check.control}: ${check.message}`,
      file: at.file,
      line: at.line,
      scope: `app:${check.id}`,
      token: check.id,
      snippet: check.id
    }];
  });
}

// ─── saying it ───────────────────────────────────────────────────────────────

const NAMED = 4;

/** The findings of a rules:check report that answer to the security baseline, one line each. */
function protectionLines(report) {
  const own = ((report && report.findings) || []).filter((finding) => finding.control);
  const lines = own.slice(0, NAMED).map(({ message, file, line }) => `${message} (${file}:${line})`);
  return own.length > NAMED ? [...lines, `+${own.length - NAMED} more in .aioson/context/rules-check.json`] : lines;
}

module.exports = { findInsecurePatterns, findMissingProtection, protectionLines, isShipped, withoutComments, PASSWORD_CHECK, PROTECTION_EXTS };
