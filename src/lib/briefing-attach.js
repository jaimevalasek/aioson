'use strict';

/**
 * Screens and files the person gives in the chat, kept with the delivery.
 *
 * An image pasted into a chat lives only in that chat: the next session,
 * @product, @dev and the outcome records never see it, so a delivery that
 * started from screens is measured as one that did not. `briefing:attach`
 * copies the files the person pointed at (a path, a drag-and-drop, a host's
 * clipboard file such as the Play's) into the delivery's source pack,
 * `plans/{slug}/attached/`, where briefing:sources inventories them like any
 * other source. Images that exist only in the chat, with no file anywhere,
 * are counted in `.aioson/briefings/{slug}/inputs.json`, so the record still
 * says the delivery started from screens.
 *
 * Copies only: the original is never moved. No symlinks, no secrets-shaped
 * names, no code or binary blobs, bounded size and count.
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { classifyPath } = require('./briefing-source-pack');
const { validateFeatureSlug } = require('../verification/path-policy');

const ATTACH_DIR = 'attached';
const INPUTS_FILE = 'inputs.json';
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 50;
const MAX_PASTED = 200;
const ALLOWED_FAMILIES = new Set(['visual', 'document', 'documentation', 'data', 'database', 'structured']);

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// Windows device names: a file whose name up to its FIRST dot is one of these
// (any case, any extension) cannot be indexed by Git for Windows, so one
// `aux.png` made `git add -A` of the whole project abort.
const DEVICE_NAMES = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;

function safeName(base) {
  const ext = path.extname(base).toLowerCase();
  let stem = path.basename(base, path.extname(base))
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80) || 'file';
  const [first, ...rest] = stem.split('.');
  if (DEVICE_NAMES.test(first)) stem = [`${first}-file`, ...rest].join('.');
  return `${stem}${ext}`;
}

function realOrNull(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

function inside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The attach folder resolves inside the project: the deepest part of it that
 * already exists is resolved through links and junctions, and must stay
 * under the project's real folder. A `plans` (or `plans/{slug}`, or
 * `attached`) that points elsewhere is refused before anything is created.
 */
function destinationInsideProject(targetDir, dir) {
  const root = realOrNull(targetDir);
  if (!root) return false;
  let probe = dir;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    probe = parent;
  }
  const real = realOrNull(probe);
  return Boolean(real) && inside(real, root);
}

function freeName(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = name;
  for (let n = 2; fs.existsSync(path.join(dir, candidate)); n += 1) candidate = `${stem}-${n}${ext}`;
  return candidate;
}

function existingHashes(dir) {
  const hashes = new Map();
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return hashes; }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try { hashes.set(sha256(path.join(dir, entry.name)), entry.name); } catch { /* unreadable: ignored */ }
  }
  return hashes;
}

function packDir(targetDir, slug) {
  return path.join(targetDir, 'plans', slug, ATTACH_DIR);
}

function toPosix(value) {
  return String(value).replace(/\\/g, '/');
}

/**
 * One named file before anything is copied: `{ skip }` (the skipped entry,
 * with its reason) when it is not taken, else its `{ stat, family }`.
 */
function screenFile(file, dir) {
  let stat;
  try { stat = fs.lstatSync(file); } catch { return { skip: { file, reason: 'not_found' } }; }
  if (stat.isSymbolicLink() || !stat.isFile()) return { skip: { file, reason: 'not_a_regular_file' } };
  if (stat.size > MAX_FILE_BYTES) return { skip: { file, reason: 'too_large' } };
  const { family } = classifyPath(path.basename(file));
  if (!ALLOWED_FAMILIES.has(family)) return { skip: { file, reason: family === 'blocked' ? 'blocked_type' : 'unsupported_type' } };
  if (path.resolve(path.dirname(file)) === path.resolve(dir)) return { skip: { file, reason: 'already_attached' } };
  return { stat, family };
}

/**
 * attachFiles(targetDir, slug, files) → { ok, dir, attached: [{ from, to, family, bytes }], skipped: [{ file, reason }] }
 * `files` are absolute paths (the command resolves what the person typed).
 */
function attachFiles(targetDir, slug, files) {
  const valid = validateFeatureSlug(slug);
  if (!valid.ok) return { ok: false, reason: valid.reason, attached: [], skipped: [] };
  const list = (files || []).filter(Boolean);
  if (list.length === 0) return { ok: false, reason: 'no_files', attached: [], skipped: [] };
  if (list.length > MAX_FILES) return { ok: false, reason: 'too_many_files', attached: [], skipped: [] };
  const dir = packDir(targetDir, valid.feature_slug);
  if (!destinationInsideProject(targetDir, dir)) return { ok: false, reason: 'destination_outside_project', attached: [], skipped: [] };
  const attached = [];
  const skipped = [];
  let hashes = null;
  for (const file of list) {
    const screened = screenFile(file, dir);
    if (screened.skip) { skipped.push(screened.skip); continue; }
    const { stat, family } = screened;
    fs.mkdirSync(dir, { recursive: true });
    // Checked again once it exists: a link swapped in meanwhile is refused too.
    if (!destinationInsideProject(targetDir, dir)) return { ok: false, reason: 'destination_outside_project', attached, skipped };
    if (hashes === null) hashes = existingHashes(dir);
    const digest = sha256(file);
    if (hashes.has(digest)) { skipped.push({ file, reason: 'already_attached', as: hashes.get(digest) }); continue; }
    const name = freeName(dir, safeName(path.basename(file)));
    fs.copyFileSync(file, path.join(dir, name), fs.constants.COPYFILE_EXCL);
    hashes.set(digest, name);
    attached.push({ from: file, to: toPosix(path.relative(targetDir, path.join(dir, name))), family, bytes: stat.size });
  }
  return { ok: true, dir: toPosix(path.relative(targetDir, dir)), attached, skipped };
}

function inputsFile(targetDir, slug) {
  return path.join(targetDir, '.aioson', 'briefings', slug, INPUTS_FILE);
}

/** recordPasted(targetDir, slug, count) → { ok, file, pasted_images } — the count seen in the chat (0 clears). */
function recordPasted(targetDir, slug, count, { now = new Date() } = {}) {
  const valid = validateFeatureSlug(slug);
  if (!valid.ok) return { ok: false, reason: valid.reason };
  const n = Number(count);
  if (!Number.isInteger(n) || n < 0 || n > MAX_PASTED) return { ok: false, reason: 'invalid_count' };
  const file = inputsFile(targetDir, valid.feature_slug);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = { schema: 1, pasted_images: n, updated_at: now.toISOString() };
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return { ok: true, file: toPosix(path.relative(targetDir, file)), pasted_images: n };
}

/** Images recorded as pasted in the chat for this delivery (the archived copy after a close); 0 when none. */
function readPastedImages(targetDir, slug) {
  const candidates = [
    inputsFile(targetDir, slug),
    path.join(targetDir, '.aioson', 'context', 'done', slug, 'briefings', INPUTS_FILE)
  ];
  for (const file of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      const n = data && data.pasted_images;
      if (Number.isInteger(n) && n >= 0 && n <= MAX_PASTED) return n;
    } catch { /* absent or unreadable */ }
  }
  return 0;
}

// Screens the briefing says the person gave (in its ## Sources section only:
// a feature ABOUT uploaded images describes them elsewhere).
// Words are bounded by letters/digits, not \b (\b breaks on accented letters).
const LANGS = [
  {
    nouns: 'prints?|telas?|imagens?|capturas?(?: de tela)?|screenshots?|mockups?|wireframes?|esbo[cç]os?|rascunhos?',
    verbs: 'colad[oa]s?|anexad[oa]s?|enviad[oa]s?|compartilhad[oa]s?|fornecid[oa]s?|mandad[oa]s?'
  },
  {
    nouns: 'screens?|screenshots?|images?|mockups?|wireframes?|sketch(?:es)?|prints?',
    verbs: 'pasted|attached|shared|provided|sent|uploaded'
  },
  {
    nouns: 'capturas?|pantallas?|im[aá]genes|imagen',
    verbs: 'pegad[oa]s?|adjuntad[oa]s?|adjunt[oa]s?|enviad[oa]s?|compartid[oa]s?'
  },
  {
    nouns: "captures?(?: d'[ée]cran)?|[ée]crans?|images?|maquettes?",
    verbs: 'coll[ée]e?s?|jointe?s?|envoy[ée]e?s?|partag[ée]e?s?|fournie?s?'
  }
];
// "o cliente colou 3 telas", "the client pasted two screens".
const ACTORS = 'colou|colaram|anexou|anexaram|enviou|enviaram|mandou|mandaram|compartilhou|pasted|attached|shared|sent|uploaded|peg[oó]|adjunt[oó]|envi[oó]|a coll[ée]|a envoy[ée]|a partag[ée]';

function word(alternatives) {
  return `(?<![\\p{L}\\p{N}_])(?:${alternatives})(?![\\p{L}\\p{N}_])`;
}

const ALL_NOUNS = LANGS.map((l) => l.nouns).join('|');
const MENTION_RES = LANGS.flatMap(({ nouns, verbs }) => [
  new RegExp(`${word(nouns)}[^.\\n]{0,60}?${word(verbs)}`, 'iu'),
  new RegExp(`${word(verbs)}[^.\\n]{0,40}?${word(nouns)}`, 'iu')
]).concat([new RegExp(`${word(ACTORS)}[^.\\n]{0,40}?${word(ALL_NOUNS)}`, 'iu')]);

function sourcesSection(text) {
  const lines = String(text || '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Sources\s*$/.test(line));
  if (start === -1) return '';
  const end = lines.findIndex((line, i) => i > start && /^##\s+/.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end).join('\n');
}

// "Nenhuma tela anexada", "No screenshots were attached", "Ninguna captura
// enviada", "Aucune capture jointe": a source line that says NO screen came.
const NEGATION_RE = new RegExp(word([
  'n[ãa]o', 'nenhum[ao]?s?', 'nem', 'sem', 'nada', 'nunca', 'jamais',
  'not', 'none', 'never', 'without', 'nothing', "[a-z]+n['’]t",
  'ning[uú]n[ao]?s?', 'sin', 'tampoco',
  'aucune?s?', 'pas', 'sans', 'ni', 'rien'
].join('|')), 'iu');
// "no" negates in English and Spanish ("No screenshots", "No se adjuntaron",
// "No hay capturas") but is "in the" in Portuguese ("no chat"): it counts
// only right before a screen noun or "se".
const NO_RE = new RegExp(`${word('no')}\\s+(?:se\\b|(?:\\p{L}+\\s+)?${word(ALL_NOUNS)})`, 'iu');
const SENTENCE_RE = /[^.!?\n]+[.!?]*/g;

/**
 * A mention is negated when a negation word sits inside the matched span or
 * among the three words before it in the same sentence ("O cliente não
 * colou telas"); a negation later in the sentence ("colou 3 telas, não tem
 * logo") is about something else.
 */
function negated(sentence, match) {
  const before = sentence.slice(0, match.index).split(/\s+/).filter(Boolean).slice(-3).join(' ');
  const scope = `${before} ${match[0]}`;
  return NEGATION_RE.test(scope) || NO_RE.test(scope);
}

/** chatScreensMentioned(briefingText) → { mentioned, sample } */
function chatScreensMentioned(briefingText) {
  const section = sourcesSection(briefingText);
  for (const sentence of section.match(SENTENCE_RE) || []) {
    for (const re of MENTION_RES) {
      const m = re.exec(sentence);
      if (m && !negated(sentence, m)) return { mentioned: true, sample: m[0].replace(/\s+/g, ' ').trim().slice(0, 80) };
    }
  }
  return { mentioned: false, sample: null };
}

module.exports = {
  attachFiles,
  recordPasted,
  readPastedImages,
  chatScreensMentioned,
  ATTACH_DIR,
  MAX_FILE_BYTES,
  MAX_FILES
};
