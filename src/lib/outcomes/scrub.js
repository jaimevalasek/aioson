'use strict';

/**
 * The person's own words about aioson — what was good, what was bad — leave
 * this module with nothing that names or locates the project they came from.
 *
 * A comment is the only free text the outcome record carries; everything else
 * is numbers and enumerations (schema.js). What is stored locally is what
 * could ever be shared, so the scrub runs when the comment is SAVED, not only
 * when it would be sent: the person reads, in the record and in any preview,
 * exactly the text that exists.
 *
 * Removed, each replaced by one marker so the sentence still reads:
 *   - secrets (the telemetry redaction the runtime store already trusts, a
 *     bearer value, long letter+digit tokens);
 *   - code: fenced and inline code, tags, calls (`next()`), member chains
 *     (`user.isAdmin`), snake_case and `$var` identifiers, and any clause
 *     that reads as code (two code signals: braces, operators, keywords,
 *     statement ends);
 *   - URLs (with or without a scheme), git remotes, e-mail addresses in any
 *     script (`joão@exempló.com.br`, `用户@例子.测试`, `admin@intranet`),
 *     IPv4/IPv6 addresses, localhost;
 *   - file-system paths (Windows, UNC, POSIX — folder names with spaces too)
 *     and file names with a known extension;
 *   - the project's own names (project_name, folder name, feature slug) in
 *     any script, matched accent- and case-insensitively, with plurals and
 *     with words run together or split by space, dot, hyphen or underscore —
 *     a two-letter name too;
 *   - long digit runs in any script (phone, document and card numbers —
 *     dates stay);
 *   - control and invisible format characters (a zero-width space never
 *     splits a phone number into short runs); full-width forms read as ASCII.
 * Then whitespace collapses and the text is cut at TEXT_MAX characters.
 *
 * Deterministic and build-free. It cannot know every private noun a person
 * may type — the feedback screen says so and shows the scrubbed text back —
 * but every shape a machine can recognize as locating the project is gone.
 * When in doubt it removes: a lost word costs less than a leaked one.
 */

const { redactTelemetryText } = require('../telemetry-redaction');

const TEXT_MAX = 500;
const MARK = '[removido]';

const TLDS = 'com|net|org|io|dev|app|ai|co|br|us|uk|de|fr|es|pt|it|nl|ca|au|mx|ar|cl|info|biz|me|tech|cloud|site|online|store|shop|xyz|gov|edu|mil|int|local|internal|lan|test|tv|cc|ly|sh|gg|page|digital|agency|studio|solutions|services';
const URL_RE = /\b(?:https?|ftp|file|wss?|ssh|git):\/\/[^\s<>"']+|\bwww\.[^\s<>"']+/gi;
const SCP_RE = /\b[\w.-]+@[\w.-]+:[\w./~-]+/g;
// Any local part and any host, in any script, with or without a dot: an `@`
// between two word characters is an address or a handle, never prose.
const EMAIL_RE = /(?<![\p{L}\p{N}\p{M}._%+-])[\p{L}\p{N}\p{M}._%+-]+@[\p{L}\p{N}\p{M}-]+(?:\.[\p{L}\p{N}\p{M}-]+)*/gu;
// Labels in any script (`exempló.com.br`): `\b` stops at an accented letter.
const DOMAIN_RE = new RegExp(`(?<![\\p{L}\\p{N}\\p{M}-])(?:[\\p{L}\\p{N}](?:[\\p{L}\\p{N}\\p{M}-]{0,61}[\\p{L}\\p{N}\\p{M}])?\\.)+(?:${TLDS})(?![\\p{L}\\p{N}\\p{M}])(?::\\d{2,5})?(?:\\/[^\\s"'<>]*)?`, 'giu');
const LOCALHOST_RE = /\blocalhost(?::\d{2,5})?(?:\/[^\s"'<>]*)?/gi;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{2,5})?\b/g;
// fe80::1ff:fe23:4567:890a, ::1 — a time (12:30:45) has neither `::` nor a hex letter and stays.
const IPV6_RE = /(?<![\w.:])(?:[0-9a-f]{0,4}:){2,7}[0-9a-f]{0,4}(?:%\w+)?(?![\w:])/gi;
// A folder may hold spaces ("Ana Lima\"): a segment with up to three inner
// spaces is part of the path only when a separator follows it.
const WIN_PATH_RE = /(?:\b[A-Za-z]:[\\/]|\\\\)(?:[^\\/\s"'<>|]+(?: [^\\/\s"'<>|]+){0,3}[\\/])*[^\s"'<>|\\/]*/g;
const POSIX_PATH_RE = /(^|[\s("'`])((?:~|\.{1,2})?\/(?:[^\s/"'`<>]+(?: [^\s/"'`<>]+){0,3}\/)+[^\s"'`<>/]*)/g;
const RELATIVE_PATH_RE = /\b[\w.-]+(?:[\\/][\w.-]+){2,}\b/g;
// login.php, UserController.ts, contrato.docx — a name with a known code,
// config, office or media extension. Plain words with a dot stay.
const FILE_RE = /(^|[^\w@])(\.?[\w-]+(?:\.[\w-]+)*\.(?:js|mjs|cjs|jsx|ts|tsx|vue|svelte|php|py|rb|go|rs|java|kt|kts|swift|cs|cpp|cc|c|h|hpp|sql|json|ya?ml|toml|ini|env|lock|md|mdx|html?|css|scss|sass|less|sh|ps1|bat|xml|gradle|dart|ex|exs|blade|twig|prisma|graphql|gql|txt|log|csv|tsv|pdf|png|jpe?g|webp|gif|svg|zip|rar|7z|tar|gz|docx?|xlsx?|pptx?|odt|ods|odp|rtf|key|numbers|pages|fig|sketch|psd|ai|xd|mp4|mov|avi|mkv|mp3|wav|m4a|apk|ipa|exe|dmg|msi|jar|war|sqlite3?|db|bak))\b/gi;
const DOTENV_RE = /(^|\s)(\.env(?:\.[\w-]+)?)\b/g;
const BEARER_RE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
// API keys, hashes, ids: 20+ characters mixing letters and digits.
const LONG_TOKEN_RE = /[A-Za-z0-9_+=-]{20,}/g;
// Library names written like files or domains: a stack, never a location.
const LIBRARY_NAMES = new Set(['node.js', 'next.js', 'nuxt.js', 'vue.js', 'react.js', 'express.js', 'nest.js', 'three.js', 'd3.js', 'chart.js', 'alpine.js', 'ember.js', 'backbone.js', 'socket.io', 'deno.land', 'bun.sh', 'aioson.com']);
const DIGITS_RE = /\p{Nd}[\p{Nd} .\-/]{7,}\p{Nd}/gu;
// Control characters (all but tab, newline, carriage return), built from
// code points so the source holds no control character itself.
const CONTROL_RE = new RegExp(`[${[[0, 8], [11, 12], [14, 31], [127, 127]].map(([a, b]) => `\\u${a.toString(16).padStart(4, '0')}-\\u${b.toString(16).padStart(4, '0')}`).join('')}]`, 'g');
// Invisible format characters (zero-width space and joiners, soft hyphen,
// bidi controls): they split a number or an address into harmless-looking runs.
const FORMAT_RE = /\p{Cf}/gu;
// Full-width forms (U+FF01–FF5E): `１１９８７` and `＠` are digits and an at sign.
const FULLWIDTH_RE = /[\uFF01-\uFF5E]/g;

// Code the person pasted. Shapes that are code on their own are removed
// where they stand; a clause with two code signals goes whole.
const FENCE_RE = /```[\s\S]*?(?:```|$)/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const TAG_RE = /<\/?[A-Za-z][\w:-]*(?:\s[^<>\n]*)?\/?>/g;
// next(), user.save(x) — never "entrega(s)" or "delivery(ies)".
const CALL_RE = /(?<![\p{L}\p{N}_$.])[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\(([^()\n]{0,120})\)/gu;
const PLURAL_PAREN = /^(?:s|es|ies|as|os|a|o|is|ns|ões|ãos|ães)$/i;
// user.isAdmin, req.body_raw, $scope.items — a chain with a camelCase,
// snake_case or `$` part. Next.js, e.g. and versions have none.
const MEMBER_RE = /(?<![\p{L}\p{N}_$.])[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+(?![\p{L}\p{N}_$])/gu;
const CODE_PART = /[a-z][A-Z]|_|\$/;
const SNAKE_RE = /(?<![\p{L}\p{N}_])[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+(?![\p{L}\p{N}])/gu;
const DOLLAR_VAR_RE = /(?<![\p{L}\p{N}_$])\$[A-Za-z_][\w]*/gu;
// Each signal counts once per clause; prose reaches one at most (a keyword
// that is also an English word, a `;`, an arrow), code reaches two.
const CODE_SIGNALS = [
  (c) => /[{}]/.test(c),
  (c) => /;\s*(?:$|[}\n)])|;\s*[A-Za-z_$][\w$.]*\s*[=(]/.test(c),
  (c) => /===|!==|==|!=|=>|&&|\|\||\+=|-=/.test(c),
  (c) => /(?<![\p{L}\p{N}_$])[A-Za-z_$][\w$]*\s*=\s*[\w'"[{(]/u.test(c),
  (c) => /(?<![\p{L}\p{N}_])(?:return|const|let|var|function|def|elif|lambda|async|await|undefined|null|import|export)(?![\p{L}\p{N}_])/u.test(c),
  (c) => /\b(?:SELECT|INSERT|UPDATE|DELETE|FROM|WHERE|JOIN|VALUES|CREATE|DROP|ALTER)\b/.test(c),
  (c) => /(?<![\p{L}\p{N}_])(?:if|for|while|switch|catch|elif)\s*\(/u.test(c),
  (c) => [...c.matchAll(CALL_RE)].some((m) => !PLURAL_PAREN.test(m[1])),
  (c) => [...c.matchAll(MEMBER_RE)].some((m) => CODE_PART.test(m[0]))
];
// A clause ends at . ! ? followed by space or the end, or at a line break:
// the dot in `user.isAdmin` or `Next.js` is not an end.
const CLAUSE_RE = /(?:[^.!?\n]|[.!?](?![\s]|$))+[.!?]*/g;
// Dates are not identifiers: 27/11/2026, 2026-11-27.
const DATE_RE = /^(?:\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{4}-\d{2}-\d{2})$/;
// A one-word folder name that says nothing about whose project it is.
const GENERIC_NAMES = new Set(['app', 'apps', 'web', 'site', 'api', 'backend', 'frontend', 'server', 'client', 'projeto', 'project', 'demo', 'teste', 'test', 'sistema', 'system', 'dashboard', 'admin', 'src', 'code', 'aioson', 'dev', 'qa', 'ui', 'ux', 'ai', 'ia', 'prd', 'mvp', 'poc', 'cli']);

function fold(text) {
  return String(text || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function foldWords(text) {
  return fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

// A path or URL at the end of a clause keeps the clause's punctuation.
function markKeepingPunctuation(match) {
  const tail = /[.,;:!?)\]]+$/.exec(match);
  return tail ? MARK + tail[0] : MARK;
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * One pattern per project name, over accent-folded text: each word may take
 * a plural (s / es) and words may be joined by space, dot, hyphen, underscore
 * or nothing — "Loja da Maria", "lojas-da-maria", "LojasDaMaria".
 */
function namePatterns(names) {
  const seen = new Set();
  const out = [];
  for (const raw of names || []) {
    const words = foldWords(raw);
    const key = words.join(' ');
    // Two letters is a name too (a project called ZX); one letter never is.
    if (seen.has(key) || words.join('').length < 2) continue;
    if (words.length === 1 && GENERIC_NAMES.has(words[0])) continue;
    seen.add(key);
    out.push(words.map((w) => `${escapeRegExp(w)}(?:e?s)?`).join('[\\s._-]*'));
  }
  return out.sort((a, b) => b.length - a.length);
}

/**
 * Removes the project names from `text`. Matching runs on a folded copy kept
 * one UTF-16 unit per character of the original, so a match maps back by
 * position.
 */
function removeNames(text, names) {
  const patterns = namePatterns(names);
  if (patterns.length === 0) return text;
  const chars = [...text];
  const folded = chars.map((ch) => {
    const f = fold(ch);
    const one = f.length === 1 ? f : (f[0] || ch.toLowerCase());
    return one.length === 1 ? one : ' ';
  }).join('');
  const pattern = new RegExp(`(^|[^\\p{L}\\p{N}])(${patterns.join('|')})(?=$|[^\\p{L}\\p{N}])`, 'gu');
  const spans = [];
  let match;
  while ((match = pattern.exec(folded)) !== null) {
    const start = match.index + match[1].length;
    spans.push([start, start + match[2].length]);
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
  if (spans.length === 0) return text;
  let out = '';
  let cursor = 0;
  for (const [start, end] of spans) {
    out += chars.slice(cursor, start).join('') + MARK;
    cursor = end;
  }
  return out + chars.slice(cursor).join('');
}

function keepLibrary(match) {
  return LIBRARY_NAMES.has(match.toLowerCase()) ? match : markKeepingPunctuation(match);
}

function removeSecrets(text) {
  return redactTelemetryText(text)
    .replace(BEARER_RE, (whole, scheme) => `${scheme} ${MARK}`)
    .replace(LONG_TOKEN_RE, (match) => (/\d/.test(match) && /[A-Za-z]/.test(match) ? MARK : match));
}

function removeLocators(text) {
  return text.replace(URL_RE, markKeepingPunctuation)
    .replace(SCP_RE, MARK)
    .replace(EMAIL_RE, MARK)
    .replace(WIN_PATH_RE, markKeepingPunctuation)
    .replace(POSIX_PATH_RE, (whole, lead, p) => lead + markKeepingPunctuation(p))
    .replace(DOMAIN_RE, keepLibrary)
    .replace(LOCALHOST_RE, markKeepingPunctuation)
    .replace(RELATIVE_PATH_RE, (match) => (DATE_RE.test(match) ? match : MARK))
    .replace(IPV4_RE, MARK)
    .replace(IPV6_RE, (match) => (match.includes('::') || /[a-f]/i.test(match) ? MARK : match))
    .replace(DOTENV_RE, (whole, lead) => `${lead}${MARK}`)
    .replace(FILE_RE, (whole, lead, p) => (LIBRARY_NAMES.has(p.toLowerCase()) ? whole : lead + MARK))
    .replace(DIGITS_RE, (match) => (DATE_RE.test(match.trim()) ? match : MARK));
}

function codeClause(clause) {
  let signals = 0;
  for (const signal of CODE_SIGNALS) {
    CALL_RE.lastIndex = 0;
    MEMBER_RE.lastIndex = 0;
    if (signal(clause)) signals += 1;
    if (signals >= 2) return true;
  }
  return false;
}

function removeCode(text) {
  const whole = text.replace(FENCE_RE, ` ${MARK} `).replace(INLINE_CODE_RE, MARK).replace(TAG_RE, MARK);
  const clauses = whole.replace(CLAUSE_RE, (clause) => {
    if (!codeClause(clause)) return clause;
    const lead = /^\s*/.exec(clause)[0];
    const end = /[.!?]+$/.exec(clause);
    return `${lead}${MARK}${end ? end[0] : ''}`;
  });
  return clauses
    .replace(CALL_RE, (match, inner) => (PLURAL_PAREN.test(inner) ? match : MARK))
    .replace(MEMBER_RE, (match) => (CODE_PART.test(match) ? MARK : match))
    .replace(SNAKE_RE, MARK)
    .replace(DOLLAR_VAR_RE, MARK);
}

function scrubPass(text, names) {
  const out = removeNames(removeCode(removeLocators(removeSecrets(text))), names);
  return out.replace(/(?:\[removido\][\s:/\\]*){2,}/g, `${MARK} `).replace(/\s+/g, ' ').trim();
}

// Cut to `units` UTF-16 code units (the unit the server and a textarea
// maxlength count) without splitting a surrogate pair.
function cutUnits(text, units) {
  let out = text.slice(0, units);
  if (/[\ud800-\udbff]$/.test(out)) out = out.slice(0, -1);
  return out.trimEnd();
}

/**
 * Scrubs one comment. `names` are the project's own names (project_name,
 * folder name, feature slug). Returns '' for an empty or all-removed comment.
 *
 * The result is a fixed point: scrubbing it again changes nothing. A pass can
 * expose a new match (a cut leaves `abc.c`, a removal joins two halves), so
 * passes and the cut repeat until the text stops changing — the send lint
 * refuses any comment that is not stable.
 */
function scrubComment(text, { names = [], max = TEXT_MAX } = {}) {
  if (text === null || text === undefined) return '';
  let out = String(text).normalize('NFC').replace(CONTROL_RE, ' ').replace(FORMAT_RE, '')
    .replace(FULLWIDTH_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)).replace(/\u3000/g, ' ');
  for (let round = 0; round < 8; round += 1) {
    const before = out;
    out = scrubPass(out, names);
    if (out.length > max) out = `${cutUnits(out, max - 1)}…`;
    if (out === before) break;
  }
  if (out.replace(/\[removido\]/g, '').replace(/[\s.,;:!?…-]/g, '') === '') return '';
  return out;
}

module.exports = { scrubComment, namePatterns, TEXT_MAX, MARK };
