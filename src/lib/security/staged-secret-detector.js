'use strict';

const CONTENT_RULES = Object.freeze([
  {
    id: 'private_key_block',
    severity: 'error',
    confidence: 'high',
    reason: 'private key material detected',
    collectMatches: collectPrivateKeyMaterialMatches
  },
  {
    id: 'aws_access_key',
    severity: 'error',
    confidence: 'high',
    reason: 'AWS access key detected',
    pattern: /\bAKIA[0-9A-Z]{16}\b/
  },
  {
    id: 'github_token',
    severity: 'error',
    confidence: 'high',
    reason: 'GitHub token detected',
    pattern: /\b(?:github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|ghr_[A-Za-z0-9]{20,})\b/
  },
  {
    id: 'slack_token',
    severity: 'error',
    confidence: 'high',
    reason: 'Slack token detected',
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/
  },
  {
    id: 'google_api_key',
    severity: 'error',
    confidence: 'high',
    reason: 'Google API key detected',
    pattern: /\bAIza[0-9A-Za-z\-_]{35}\b/
  },
  {
    id: 'stripe_secret',
    severity: 'error',
    confidence: 'high',
    reason: 'Stripe secret key detected',
    pattern: /\bsk_(?:live|test)_[0-9A-Za-z]{16,}\b/
  },
  {
    id: 'openai_secret',
    severity: 'error',
    confidence: 'high',
    reason: 'OpenAI/Anthropic-style secret detected',
    // Modern provider keys embed '-'/'_' in the body (sk-proj-..., sk-ant-api03-...).
    // The uppercase-or-digit lookahead keeps lowercase kebab-case lookalikes
    // (CSS classes, identifiers such as sk-this-is-not-a-key) out of the rule.
    pattern: /\bsk-(?=[A-Za-z0-9_-]{20,}\b)(?=[A-Za-z0-9_-]*[A-Z0-9])(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/
  },
  {
    id: 'npm_token',
    severity: 'error',
    confidence: 'high',
    reason: 'npm token detected',
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/
  }
]);

// Quotes keep function calls out of scope. Compact values keep translated
// sentences under localization keys that mention tokens out of secret heuristics.
// The key may itself be quoted so JSON objects and Python dicts
// ({"password": "..."}) are covered, not only YAML/shell-style bare keys.
const GENERIC_SECRET_ASSIGNMENT = /(['"]?)\b([A-Z0-9_]*(?:SECRET|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|PASSWORD|PASSWD|CLIENT_SECRET)[A-Z0-9_]*)\1\s*[:=]\s*(['"`])([^'"`\n\r]{8,})\3/gi;
// Unquoted shell/.env assignments (`export SECRET_TOKEN=xK9...`). The value
// charset excludes dots/parens/quotes/`$` (env lookups, member access, calls,
// interpolation) and the collector additionally requires a digit+letter mix,
// so identifier references and comparisons (`token === other1`) stay out.
const GENERIC_SECRET_ASSIGNMENT_BARE = /\b([A-Z0-9_]*(?:SECRET|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY|PASSWORD|PASSWD|CLIENT_SECRET)[A-Z0-9_]*)\b\s*[:=]\s*(?![\s'"`])([A-Za-z0-9][A-Za-z0-9+/=_-]{11,})/gi;
const PLACEHOLDER_VALUE = /^(?:example|sample|placeholder|dummy|changeme|change-me|replace[-_]?me|your[_-]?(?:value|token|key)|test|local|localhost|xxx+)$/i;
const PLACEHOLDER_FRAGMENT = /(?:example|sample|dummy|placeholder|changeme|replace[-_]?me|your[_-]?(?:value|token|key)|localhost|local[_-]?dev)/i;
const FIXTURE_VALUE_FRAGMENT = /(?:fake|dummy|mock|fixture|example|sample|placeholder|not[-_]?real|custom|test[-_](?:only|secret|token|key|credential))/i;
const FIXTURE_SENTINEL = /aioson-secret(?:-scan)?:\s*(?:fixture|allow)(?:\s|$)/i;
const PUBLIC_IDENTIFIER = /(?:public|publishable)/i;
const TEMPLATE_INTERPOLATION_VALUE = /^\$\{[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\}$/;
// A value made only of expansions is read at run time, never stored:
// `"$(openssl rand -hex 32)"`, `"${2:?password}"`, `"${TOKEN:-}"`, `$TOKEN`,
// `{{ secrets.TOKEN }}`, `%API_TOKEN%`. A literal tail after an expansion
// (`${base}A1b2…`) is still a literal and stays under inspection. A variable
// name is one-case (`$DB_PASSWORD`, `$token`, `$1`) or words run together
// (`$ossrhPassword`, `$AdminPassword` — Gradle, PowerShell, Dart, Kotlin);
// `$` or `%…%` around material that interleaves cases and digits
// (`'$Kq8vNm3x…'`) is a literal that starts with a symbol.
// A command substitution cut by an inner quote (`"$(tr -d '\n')"`) still
// opens with a command word and a blank.
const VARIABLE_NAME = '(?:[A-Z_][A-Z0-9_]*|[a-z_][a-z0-9_]*|[a-z]{2,}(?:[A-Z][a-z]{2,})+|(?:[A-Z][a-z]{2,}){2,})';
const EXPANSION_VALUE = new RegExp(`^(?:\\$\\{[^}]*\\}|\\$\\((?:[^)]*\\)|[a-z][\\w.-]*\\s[^)]*)|\\$(?:${VARIABLE_NAME}|\\d)|\\{\\{[^}]*\\}\\}|%${VARIABLE_NAME}%|[\\s:/@.,_-])+$`);
// The value names the variable that holds the credential (`'MYSQL_ROOT_PASSWORD'`
// in a ternary, `passwordKey: 'PGPASSWORD'`) — a reference, not the secret.
// Each segment of a name is a word, at most with a number after it (`S3`,
// `OAUTH2`, `RS256`, `SHA256`, `ED25519`); a segment that interleaves letters
// and digits (`KEYPASS_X8Q2ZK4M1P`) is material.
const CREDENTIAL_VARIABLE_VALUE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/;
const CREDENTIAL_VARIABLE_SEGMENT = /^(?:[A-Z]+\d{0,5}|\d{1,2})$/;
const CREDENTIAL_VARIABLE_NOUN = /(?:PASSWORD|PASSWD|PWD|PASS|SECRET|TOKEN|KEY)/;
// Function words of the languages a UI is commonly written in. A multi-word
// value that carries one, or ends like a sentence, is a message ("Informe a
// senha.", "A VPS recusou a entrada"); a passphrase ("correct horse battery
// staple") carries neither and stays under inspection.
const SENTENCE_FUNCTION_WORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'is', 'are', 'in', 'on', 'for', 'with', 'and', 'or', 'not', 'your', 'you', 'this', 'that', 'please', 'must',
  'o', 'as', 'os', 'de', 'da', 'do', 'das', 'dos', 'e', 'em', 'um', 'uma', 'para', 'com', 'não', 'sua', 'seu', 'por', 'no', 'na', 'ao',
  'el', 'la', 'los', 'las', 'y', 'un', 'su', 'le', 'les', 'des', 'et', 'une', 'pour', 'avec', 'votre', 'ne', 'pas'
]);
// Segments that belong to a provider's own key prefix, not to the random body.
const PROVIDER_PREFIX_WORDS = new Set(['proj', 'ant', 'api', 'live', 'test', 'admin', 'svcacct', 'pat', 'github', 'xoxb', 'xoxp']);
// Line breaks accepted after the header and between payload lines: real CRLF/LF,
// plus the escaped forms used when a PEM is flattened into one line — `\n`
// (.env values, shell exports), `\r\n` (escaped CRLF) and `\\n` (JS/JSON source
// strings with a double backslash). `\\r?\\?n` covers all three.
const PRIVATE_KEY_HEADER = /-----BEGIN(?: [A-Z0-9]+)? PRIVATE KEY-----/g;
const PRIVATE_KEY_PAYLOAD_LINE = /^[ \t]*([A-Za-z0-9+/=]{16,})[ \t]*(?:(?:\r?\n)|\\r?\\?n|$)/;
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Localization resources hold human-facing strings by definition. Besides the
// classic directory names, a file whose basename is a locale tag (`en.json`,
// `pt-BR.json`, `messages.en_US.yml`) or whose format exists only for
// translations (.po/.arb/.xliff/.resx/.strings) is a translation file wherever
// it lives — next-intl, i18next, Laravel, Flutter, gettext, .NET and iOS all
// name files this way.
// The language subtag must be a real one (ISO 639-1, plus the three-letter
// codes of the major languages and the few translation tools ship without a
// two-letter form): `api.ts`, `db.ts`, `app.yml` and `secrets.dev.json` are
// not translation files.
const MAJOR_LANGUAGES = 'en es fr de pt it ja ko zh ru nl pl sv uk vi eng deu ger fra fre spa por ita jpn kor zho chi rus nld ara hin swe ukr vie tur heb';
const LANGUAGE_CODES = new Set((
  'aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu '
  + 'fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km '
  + 'kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om '
  + 'or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr '
  + `ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu ast ckb fil haw yue ${MAJOR_LANGUAGES}`
).split(' '));
const LOCALIZATION_DIR = /(^|\/)(?:i18n|locales?|translations?|l10n|intl|nls|langs?)(\/|$)/i;
const LOCALIZATION_EXTENSION = /\.(?:po|pot|arb|xlf|xliff|resx|strings|stringsdict|ftl)$/i;
// A file named for a locale: `<language>` or `<language>-<region>` before the
// extension, optionally after a prefix (`messages.en_US.yml`). The region is
// two letters in any case (`pt-BR`, `en-us`), a script (`zh-Hans`) or a UN
// area (`es-419`).
const LOCALE_FILE = /^(.+)\.(json|ya?ml|[cm]?js|ts|php|properties|toml|xml|ini|resx)$/;
const LOCALE_WITH_REGION = /^(?:(.*)[._-])?([a-z]{2,3})[-_]([A-Za-z]{2}|[A-Z][a-z]{3}|\d{3})$/;
const LOCALE_BARE = /^(?:(.*)[._-])?([a-z]{2,3})$/;
// `pt-BR`, `zh-Hans`, `es-419` — and a lowercase region after a major
// language (`en-us`, `zh-cn`, `pt_br`) — are locale tags by their shape alone.
// A bare code, or a lowercase region after a minor one, is also an ordinary
// file name (`os.ts`, `io.ts`, `my.yml`, `sa.json`, `spa.ts`, `no-op.js`,
// `to-do.json`): it needs the place to say "translations" too — a folder or
// prefix that names them, or a sibling locale file.
const UNAMBIGUOUS_REGION = /^(?:[A-Z]{2}|[A-Z][a-z]{3}|\d{3})$/;
const LOCALE_EVIDENCE_DIR = /(^|\/)(?:languages|messages|dictionaries|strings)\//i;
const LOCALE_EVIDENCE_PREFIX = /(?:^|[._-])(?:i18n|locales?|translations?|l10n|intl|nls|langs?|languages|messages|strings)$/i;
const MAJOR_LANGUAGE_SET = new Set(MAJOR_LANGUAGES.split(' '));

function isLocaleTagShape(name) {
  return UNAMBIGUOUS_REGION.test(name.region) || (/^[a-z]{2}$/.test(name.region) && MAJOR_LANGUAGE_SET.has(name.language));
}

// Segments a credential noun can be followed by when the identifier names
// something ABOUT the credential (its UI label, input hint, policy, header
// name, lifetime) rather than the credential itself. `confirm_password_label`,
// `API_KEY_HEADER`, `TOKEN_TTL` are descriptors; `password_reset_token` is not
// because the noun comes last.
const CREDENTIAL_TERMS = new Set(['secret', 'token', 'key', 'password', 'passwd']);
const DESCRIPTOR_TERMS = new Set([
  'label', 'labels', 'placeholder', 'title', 'hint', 'hints', 'help', 'text', 'message', 'msg', 'error', 'errors',
  'meta', 'description', 'desc', 'required', 'invalid', 'mismatch', 'short', 'weak', 'strength', 'rule', 'rules',
  'policy', 'reset', 'forgot', 'forgotten', 'change', 'changed', 'confirm', 'confirmation', 'field', 'input',
  'button', 'btn', 'link', 'page', 'heading', 'caption', 'tooltip', 'aria', 'cta', 'subtitle', 'prompt', 'empty',
  'success', 'warning', 'notice', 'info', 'name', 'type', 'kind', 'header', 'prefix', 'length', 'min', 'max',
  'ttl', 'expiry', 'expires', 'expired', 'count', 'limit', 'url', 'path', 'endpoint', 'param', 'query', 'cookie',
  'id', 'format', 'pattern', 'regex', 'mask', 'icon', 'visible', 'hidden', 'toggle', 'show', 'hide', 'copy',
  'copied', 'sent', 'resend', 'status', 'state', 'enabled', 'disabled', 'flag', 'mode'
]);
// The word itself, in the languages a UI is commonly authored in, is a label
// (`"password_label": "Password"`, `senha: "Senha"`), never the credential.
const CREDENTIAL_LABEL_WORD = /^(?:password|passwd|passphrase|secret|token|api ?key|access ?token|senha|contrase[ñn]a|clave|palavra-passe|mot de passe|passwort|kennwort|wachtwoord|parola|пароль)$/i;
// Lexer/AST/lint reports and design-token files say `token` for a symbol, not
// a credential. Word-shaped identifiers (`DashboardView`, `inboxClient`,
// `file-size`) have essentially zero chance of being random credential
// material, which always mixes in digits.
const WORD_CASED_IDENTIFIER = /^(?:(?:[A-Z][a-z]{2,}){2,}|[a-z]{2,}(?:[A-Z][a-z]{2,})+|[a-z]{2,}(?:[-_][a-z]{2,})+)$/;

function collectPrivateKeyMaterialMatches(text) {
  const matches = [];
  let header;

  PRIVATE_KEY_HEADER.lastIndex = 0;
  while ((header = PRIVATE_KEY_HEADER.exec(text)) !== null) {
    const afterHeader = text.slice(header.index + header[0].length);
    const lineBreak = afterHeader.match(/^[ \t]*(?:\r?\n|\\r?\\?n)/);
    if (!lineBreak) continue;

    let cursor = header.index + header[0].length + lineBreak[0].length;
    let payloadLength = 0;
    while (cursor < text.length) {
      const payloadLine = text.slice(cursor).match(PRIVATE_KEY_PAYLOAD_LINE);
      if (!payloadLine) break;
      payloadLength += payloadLine[1].length;
      cursor += payloadLine[0].length;
    }

    // A marker is public syntax, not a secret. Require enough plausible Base64
    // payload to distinguish actual (even truncated) PEM material from marker
    // lists, validation messages, and explicitly redacted test samples.
    if (payloadLength >= 64) {
      matches.push({
        index: header.index,
        value: text.slice(header.index, cursor)
      });
    }
  }

  return matches;
}

function normalizeRelPath(relPath) {
  return String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function isTestSourcePath(relPath) {
  const normalized = normalizeRelPath(relPath);
  return /(^|\/)(?:tests?|__tests__)(\/|$)/i.test(normalized)
    || /\.(?:test|spec)\.[^/]+$/i.test(normalized);
}

// Besides tests, fixtures and mocks: end-to-end and testing-tool folders, and
// the QA evidence AIOSON writes under `.aioson/qa/` (browser walkthroughs that
// log in as the seeded test users).
function isFixturePath(relPath) {
  const normalized = normalizeRelPath(relPath);
  return isTestSourcePath(normalized)
    || /(^|\/)(?:fixtures?|mocks?|e2e|testing)(\/|$)/i.test(normalized)
    || /(^|\/)\.aioson\/qa\//i.test(normalized);
}

function isSyntheticUtilityPath(relPath) {
  const normalized = normalizeRelPath(relPath);
  return /(^|\/)(?:scripts?|tools?)\/.*(?:smoke|fixture|mock|seed)[^/]*$/i.test(normalized);
}

// The locale tag a file name ends with ({ prefix, language, region, ext }), or null.
function parseLocaleName(base) {
  const file = LOCALE_FILE.exec(base);
  if (!file) return null;
  for (const pattern of [LOCALE_WITH_REGION, LOCALE_BARE]) {
    const match = pattern.exec(file[1]);
    if (match && LANGUAGE_CODES.has(match[2])) {
      return { prefix: match[1] || '', language: match[2], region: match[3] || '', ext: file[2] };
    }
  }
  return null;
}

// Another file of the folder with the same prefix and extension, named for a
// major language or a tag with an unambiguous region: the folder holds a
// locale set (`dictionaries/en.json` next to `dictionaries/pt.json`).
function hasLocaleSibling(name, base, siblings) {
  const names = (typeof siblings === 'function' ? siblings() : siblings) || [];
  return names.some((other) => {
    const tag = other === base ? null : parseLocaleName(other);
    return Boolean(tag) && tag.ext === name.ext && tag.prefix === name.prefix
      && (isLocaleTagShape(tag) || MAJOR_LANGUAGE_SET.has(tag.language));
  });
}

/**
 * `siblings` (optional) are the file names of the same folder, or a function
 * that lists them — asked only for a name that is ambiguous on its own.
 */
function isLocalizationPath(relPath, siblings) {
  const normalized = normalizeRelPath(relPath);
  if (LOCALIZATION_DIR.test(normalized) || LOCALIZATION_EXTENSION.test(normalized)) return true;
  const base = normalized.split('/').pop() || '';
  const name = parseLocaleName(base);
  if (!name) return false;
  if (isLocaleTagShape(name)) return true;
  return LOCALE_EVIDENCE_DIR.test(normalized) || LOCALE_EVIDENCE_PREFIX.test(name.prefix)
    || hasLocaleSibling(name, base, siblings);
}

function identifierTerms(variableName) {
  return String(variableName || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * True when the identifier describes an attribute of a credential (label,
 * input hint, header name, lifetime…) instead of holding one: every term after
 * the last credential noun is a descriptor.
 */
function isCredentialDescriptorName(variableName) {
  const terms = identifierTerms(variableName);
  let last = -1;
  terms.forEach((term, index) => {
    if (CREDENTIAL_TERMS.has(term)) last = index;
  });
  if (last === -1 || last === terms.length - 1) return false;
  return terms.slice(last + 1).every((term) => DESCRIPTOR_TERMS.has(term));
}

function isTokenFamilyName(variableName) {
  const terms = identifierTerms(variableName);
  const credentialTerms = terms.filter((term) => CREDENTIAL_TERMS.has(term));
  return credentialTerms.length > 0 && credentialTerms.every((term) => term === 'token');
}

function isMaskValue(value) {
  return !/[A-Za-z0-9]/.test(String(value || ''));
}

// A multi-word value with sentence punctuation on any word ("Allow command? [y/n]")
// or a function word reads as a message. Passwords people compose from words
// end on a year ("Welcome to Acme 2024", "Senha do Banco 2024!") or are short
// and carry a word that mixes letters and digits or a number at the end
// ("Hunter2 rocks!", "Acme rocks 42"). A longer message may name a product or
// a count without being a password ("Invalid OAuth2 access token.", "Use 2FA
// instead of a password.", "Senha incorreta. Tentativas restantes: 10").
const PASSWORD_NUMBER_TAIL = /^\d{2,}[!@#$%&*?.]*$/;
const PASSWORD_YEAR_TAIL = /^(?:19|20)\d{2}[!@#$%&*?.]*$/;
const COMPOSED_PASSWORD_WORDS = 3;
function isComposedPassword(words) {
  const last = words[words.length - 1];
  if (PASSWORD_YEAR_TAIL.test(last)) return true;
  if (words.length > COMPOSED_PASSWORD_WORDS) return false;
  return PASSWORD_NUMBER_TAIL.test(last) || words.some((word) => /\p{L}/u.test(word) && /\d/.test(word));
}

function isSentenceValue(value) {
  const words = String(value || '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 2 || isComposedPassword(words)) return false;
  if (words.some((word) => /[.!?…]$/.test(word))) return true;
  return words.some((word) => SENTENCE_FUNCTION_WORDS.has(word.toLowerCase()));
}

function isUiStringValue(variableName, value) {
  const raw = String(value || '').trim();
  if (isMaskValue(raw)) return true;
  if (CREDENTIAL_LABEL_WORD.test(raw)) return true;
  if (isSentenceValue(raw)) return true;
  return isCredentialDescriptorName(variableName);
}

/**
 * True when the value is not stored credential material by its own shape: an
 * expansion read at run time, or the NAME of the variable holding the secret.
 */
function isReferenceValue(value) {
  const raw = String(value || '').trim();
  if (EXPANSION_VALUE.test(raw)) return true;
  return CREDENTIAL_VARIABLE_VALUE.test(raw) && CREDENTIAL_VARIABLE_NOUN.test(raw)
    && raw.split('_').every((segment) => CREDENTIAL_VARIABLE_SEGMENT.test(segment));
}

// A value that spells its own identifier (`MISSING_TOKEN = 'missing_token'`)
// is an enum or error code, not a secret.
function isSelfNamedValue(variableName, value) {
  const squash = (text) => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return squash(value).length > 0 && squash(value) === squash(variableName);
}

/**
 * A quoted span that starts with whitespace or a closing bracket or separator
 * is prose caught between two code spans or strings (`?token=` e URL com
 * `/api/auth`), never a credential: secrets have no leading blank and do not
 * start with `,`, `;` or `)`. A trailing blank alone proves nothing (a pasted
 * secret keeps one); it marks prose only on a span of several words.
 */
function isProseFragment(rawValue) {
  const raw = String(rawValue || '');
  return /^[\s,;)\]}]/.test(raw) || (/\s$/.test(raw) && /\S\s+\S/.test(raw));
}

/**
 * In a test or fixture path, a value a person typed — words and short numbers
 * (`SECRET-PHASE-2`, `NOVA-SENHA-DE-RESERVA-2026`, `never expose`), a word
 * with a numeric tail (`ana12345`, `MySecretPass123`, `Senha123!`), or digits
 * only (a phone, a PIN) — is a fixture. A typed word is one case or a few
 * capitalized words run together; random credential material interleaves
 * cases or letters and digits (`kQwZxVbNmLpR`, `A1b2C3d4E5f6G7h8`) and stays
 * under inspection. A longer run of words, or one with an acronym in it
 * (`ThisIsMyVeryLongTestPassword`, `testAPIKey123`, `MySQLRootPass1`), is
 * typed when every word can be said — it has a vowel and never four
 * consonants in a row — and at most one acronym sits among them; random
 * mixed-case letters break one of those within a few humps.
 */
const HUMAN_WORD = /^(?:\p{Lu}?\p{Ll}+(?:\p{Lu}\p{Ll}+){0,3}|\p{Lu}+)\d{0,8}$/u;
const CAMEL_HUMP = /\p{Lu}{2,}(?=\p{Lu}\p{Ll}|$)|\p{Lu}?\p{Ll}+/gu;
const ACRONYM = /^\p{Lu}{2,5}$/u;
const SAYABLE_WORD = (word) => word.length >= 2 && /[aeiouy]/i.test(word) && !/[^aeiouy]{4}/i.test(word);
function isSpelledCamelWord(part) {
  const letters = part.replace(/\d{0,8}$/, '').normalize('NFD').replace(/\p{M}/gu, '');
  const humps = letters.match(CAMEL_HUMP) || [];
  if (humps.length < 2 || humps.join('') !== letters) return false;
  const words = humps.filter((hump) => !ACRONYM.test(hump));
  return humps.length - words.length <= 1 && words.length >= 2 && words.every(SAYABLE_WORD);
}

function isHumanComposedValue(value) {
  const raw = String(value || '').trim().replace(/\$\{[^}]*\}/g, ' ');
  if (/^[\d\s()+.-]+$/.test(raw) && /\d/.test(raw)) return true;
  const parts = raw.split(/[\s._:/\\@()+!-]+/).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((part) => HUMAN_WORD.test(part) || isSpelledCamelWord(part) || /^\d{1,4}$/.test(part))
    && parts.some((part) => /^\p{L}{3,}/u.test(part));
}

function isSymbolUnderTokenKey(variableName, value) {
  return isTokenFamilyName(variableName) && WORD_CASED_IDENTIFIER.test(String(value || '').trim());
}

function lineNumberAt(text, index) {
  return text.slice(0, Math.max(0, index)).split('\n').length;
}

function lineContextAt(text, index) {
  const lineStart = text.lastIndexOf('\n', Math.max(0, index - 1)) + 1;
  const lineEndMatch = text.indexOf('\n', index);
  const lineEnd = lineEndMatch === -1 ? text.length : lineEndMatch;
  const previousEnd = Math.max(0, lineStart - 1);
  const previousStart = text.lastIndexOf('\n', Math.max(0, previousEnd - 1)) + 1;
  return {
    line: text.slice(lineStart, lineEnd),
    previousLine: lineStart > 0 ? text.slice(previousStart, previousEnd) : ''
  };
}

function isObviouslySyntheticSecret(value) {
  const raw = String(value || '');
  const normalized = String(value || '').replace(/[^A-Za-z0-9]/g, '');
  if (normalized.length < 12) return false;
  if (UUID_VALUE.test(raw)) {
    const zeroCount = (normalized.match(/0/g) || []).length;
    if (zeroCount >= 24 || new Set(normalized.toLowerCase()).size <= 4) return true;
  }
  if (/^(.)\1{11,}$/i.test(normalized)) return true;
  if (/(?:abcdefghijklmnopqrstuvwxyz|0123456789|1234567890|abcdefabcdef|abc123abc123)/i.test(normalized)) return true;
  // A body spelled in words (`own`, `kimi`, `camera` after the provider prefix): random key
  // segments are long and never two short lowercase words in a row.
  const words = raw.split(/[-_]+/).filter((segment) => /^[a-z]{3,12}$/.test(segment) && !PROVIDER_PREFIX_WORDS.has(segment));
  if (words.length >= 2) return true;
  return /(?:fake|dummy|mock|fixture|example|placeholder|notreal)/i.test(normalized);
}

function isSelfDescribingSyntheticValue(variableName, value) {
  const raw = String(value || '');
  if (raw !== raw.toLowerCase() || !/^[a-z0-9]+(?:[-_][a-z0-9]+)+$/.test(raw)) return false;

  const variableTerms = String(variableName || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const valueTerms = raw.split(/[-_]+/).filter(Boolean);
  return valueTerms.some((term) => variableTerms.includes(term));
}

function hasExplicitFixtureEvidence(relPath, context, matchedValue) {
  if (!isFixturePath(relPath)) return false;
  if (FIXTURE_SENTINEL.test(context.line) || FIXTURE_SENTINEL.test(context.previousLine)) return true;
  return isObviouslySyntheticSecret(matchedValue);
}

function createFinding(rule, relPath, text, index) {
  return {
    type: 'content',
    severity: rule.severity,
    confidence: rule.confidence,
    id: rule.id,
    path: relPath,
    reason: rule.reason,
    line: lineNumberAt(text, index)
  };
}

function createSuppressed(finding, reason) {
  return {
    ...finding,
    severity: 'notice',
    disposition: 'suppressed',
    suppressionReason: reason
  };
}

function ruleMatchesIn(rule, text) {
  if (typeof rule.collectMatches === 'function') return rule.collectMatches(text);
  const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
  const pattern = new RegExp(rule.pattern.source, flags);
  return [...text.matchAll(pattern)].map((match) => ({ index: match.index, value: match[0] }));
}

function collectHighConfidenceFindings(relPath, text, offsets) {
  const findings = [];
  const suppressed = [];

  for (const rule of CONTENT_RULES) {
    for (const match of ruleMatchesIn(rule, text)) {
      const finding = createFinding(rule, relPath, text, match.index);
      if (offsets) finding.offset = match.index;
      const context = lineContextAt(text, match.index);
      if (hasExplicitFixtureEvidence(relPath, context, match.value)) {
        suppressed.push(createSuppressed(finding, 'explicit synthetic fixture evidence'));
      } else {
        findings.push(finding);
      }
    }
  }

  return { findings, suppressed };
}

// Value shapes that are never stored credential material, whatever the path:
// a placeholder, prose caught between code spans, an expansion or variable
// name, and UI text (a label, a mask, a sentence, a descriptor of the
// credential). Whitespace alone is not proof: a passphrase in runtime code
// stays under inspection.
function isNonCredentialValue(variableName, value, rawValue) {
  return PUBLIC_IDENTIFIER.test(variableName)
    || PLACEHOLDER_VALUE.test(value) || PLACEHOLDER_FRAGMENT.test(value)
    || isProseFragment(rawValue) || isReferenceValue(value) || isSelfNamedValue(variableName, value)
    || isUiStringValue(variableName, value);
}

function hasGenericFixtureEvidence(relPath, text, index, variableName, value) {
  if (!isFixturePath(relPath) && !isSyntheticUtilityPath(relPath)) return false;
  const context = lineContextAt(text, index);
  return FIXTURE_VALUE_FRAGMENT.test(value)
    || isObviouslySyntheticSecret(value)
    || isSelfDescribingSyntheticValue(variableName, value)
    || isHumanComposedValue(value)
    || TEMPLATE_INTERPOLATION_VALUE.test(value)
    || FIXTURE_SENTINEL.test(context.line)
    || FIXTURE_SENTINEL.test(context.previousLine);
}

// Why a candidate that survived the value checks is still not a finding, or null.
// Translation resources hold human-facing strings by definition; the notice
// keeps them visible so the audit trail stays honest.
function genericSuppressionReason(relPath, text, index, variableName, value, sink) {
  if (sink.isLocalization()) return 'localization resource holds human-facing strings';
  if (isSymbolUnderTokenKey(variableName, value)) return 'word-shaped symbol name under a token key, not credential material';
  if (hasGenericFixtureEvidence(relPath, text, index, variableName, value)) return 'test or fixture value is explicitly synthetic';
  return null;
}

// The match may run past its first line (`SECRET =` then the value below it,
// a JSON or YAML value on its own line): `endLine` names the line the value
// ends on, so a judgement about "this line" can read every line it spans.
// It is the key's line plus the line breaks inside the match — the text before
// the match is counted once.
function evaluateGenericCandidate(relPath, text, candidate, sink) {
  const { variableName, value, index, end, rawValue } = candidate;
  if (isNonCredentialValue(variableName, value, rawValue)) return;
  const line = lineNumberAt(text, index);
  const endLine = line + (text.slice(index, end).match(/\n/g) || []).length;
  const finding = {
    type: 'content',
    severity: 'warning',
    confidence: 'medium',
    id: 'generic_secret_assignment',
    path: relPath,
    reason: `possible secret assignment detected for ${variableName}`,
    line,
    ...(endLine > line ? { endLine } : {}),
    ...(sink.offsets ? { offset: index } : {})
  };
  const reason = genericSuppressionReason(relPath, text, index, variableName, value, sink);
  if (reason) sink.suppressed.push(createSuppressed(finding, reason));
  else sink.findings.push(finding);
}

// Bare values carry no quote evidence, so they need a credential shape:
// letters AND digits (identifier references and numeric config lack the mix),
// and no inner `=` — Base64 pads only at the end, so `TokenIsElevated=0/TokenElevationType=3`
// is a `k=v` chain, not encoded material.
function isBareCredentialShape(value) {
  return /[A-Za-z]/.test(value) && /[0-9]/.test(value) && !/=[^=]/.test(value);
}

function once(compute) {
  let value;
  let done = false;
  return () => {
    if (!done) {
      value = compute();
      done = true;
    }
    return value;
  };
}

function collectGenericAssignmentFindings(relPath, text, options) {
  const sink = {
    findings: [],
    suppressed: [],
    offsets: Boolean(options.offsets),
    // Asked only when a candidate survives the value checks; the answer may
    // need the folder's file names, so it is computed once per file.
    isLocalization: once(() => isLocalizationPath(relPath, options.siblings))
  };
  const span = (match) => ({ index: match.index, end: match.index + match[0].length - 1 });
  for (const match of text.matchAll(new RegExp(GENERIC_SECRET_ASSIGNMENT.source, GENERIC_SECRET_ASSIGNMENT.flags))) {
    const rawValue = String(match[4] || '');
    evaluateGenericCandidate(relPath, text, { variableName: String(match[2] || ''), value: rawValue.trim(), rawValue, ...span(match) }, sink);
  }
  for (const match of text.matchAll(new RegExp(GENERIC_SECRET_ASSIGNMENT_BARE.source, GENERIC_SECRET_ASSIGNMENT_BARE.flags))) {
    const value = String(match[2] || '');
    if (!isBareCredentialShape(value)) continue;
    evaluateGenericCandidate(relPath, text, { variableName: String(match[1] || ''), value, rawValue: value, ...span(match) }, sink);
  }
  return sink;
}

/**
 * `options.siblings`: the file names of the path's folder (or a function that
 * lists them), read only for a file name that may or may not be a locale file.
 * `options.offsets`: each finding also carries `offset`, the position of its
 * match in `text` — a caller that scans a file in overlapping pieces tells a
 * match seen twice from two matches on one line by it.
 */
function collectStagedSecretFindings(relPath, text, options = {}) {
  const highConfidence = collectHighConfidenceFindings(relPath, text, Boolean(options.offsets));
  const generic = collectGenericAssignmentFindings(relPath, text, options);
  return {
    findings: [...highConfidence.findings, ...generic.findings],
    suppressed: [...highConfidence.suppressed, ...generic.suppressed]
  };
}

module.exports = {
  CONTENT_RULES,
  collectStagedSecretFindings,
  isFixturePath,
  isTestSourcePath,
  isLocalizationPath,
  isCredentialDescriptorName,
  isUiStringValue,
  isSymbolUnderTokenKey,
  isObviouslySyntheticSecret,
  FIXTURE_SENTINEL
};
