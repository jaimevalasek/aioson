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

function safeName(base) {
  const ext = path.extname(base).toLowerCase();
  const stem = path.basename(base, path.extname(base))
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80) || 'file';
  return `${stem}${ext}`;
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
  const attached = [];
  const skipped = [];
  let hashes = null;
  for (const file of list) {
    let stat;
    try { stat = fs.lstatSync(file); } catch { skipped.push({ file, reason: 'not_found' }); continue; }
    if (stat.isSymbolicLink() || !stat.isFile()) { skipped.push({ file, reason: 'not_a_regular_file' }); continue; }
    if (stat.size > MAX_FILE_BYTES) { skipped.push({ file, reason: 'too_large' }); continue; }
    const { family } = classifyPath(path.basename(file));
    if (!ALLOWED_FAMILIES.has(family)) { skipped.push({ file, reason: family === 'blocked' ? 'blocked_type' : 'unsupported_type' }); continue; }
    if (path.resolve(path.dirname(file)) === path.resolve(dir)) { skipped.push({ file, reason: 'already_attached' }); continue; }
    fs.mkdirSync(dir, { recursive: true });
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

/** chatScreensMentioned(briefingText) → { mentioned, sample } */
function chatScreensMentioned(briefingText) {
  const section = sourcesSection(briefingText);
  for (const re of MENTION_RES) {
    const m = re.exec(section);
    if (m) return { mentioned: true, sample: m[0].replace(/\s+/g, ' ').trim().slice(0, 80) };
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
