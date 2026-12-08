'use strict';

/**
 * Reading only the part of a large file the task needs — the engine behind
 * read:outline, read:section, read:find and the read guard's refusal.
 *
 * Measured on consumer transcripts (428 sessions, 25 projects): whole reads
 * of `.aioson/` files over 8k chars came to ~3.5M tokens, and 630 of those 660
 * reads had no command pointing at the part the agent needed. A path gives the
 * model one choice — all of the file or none of it; these give it the map and
 * the slice.
 *
 * Deterministic and build-free: markdown headings (lib/section-focus), HTML
 * landmarks, JSON keys, line blocks for anything else. Line numbers are
 * 1-based and inclusive — the numbers Read's offset/limit take.
 *
 * One answer never passes RANGE_LIMIT. A line longer than that (45 of 70
 * consumer prototypes carry one: an image or a font embedded as a data: URI,
 * a minified style) is cut by column, and the answer says the column its rest
 * continues from (`--from-col`); a long data: URI is shown as its head and its
 * size, so the markup around it fits one read.
 */

const fs = require('node:fs');
const path = require('node:path');
const { outlineMarkdown } = require('./section-focus');

// One read of a large file returns at most RANGE_LIMIT.
const RANGE_LIMIT = 12000;
const MAX_OUTLINE = 40;
const MAX_HITS = 3;
const HIT_CHARS = 200;
const TEXT_BLOCK_LINES = 150;
const MAX_READ_BYTES = 20 * 1024 * 1024;
const MAX_FOLDER_FILES = 400;
const FOLDER_KINDS = new Set(['.md', '.markdown', '.mdx', '.html', '.htm', '.json', '.jsonl', '.txt', '.yaml', '.yml', '.csv']);
// Finished or discarded work: a folder search leaves these out unless --all
// (in a mature project `done/` alone held 333 of the first 400 files).
const ARCHIVE_DIRS = new Set(['done', '_archived', 'abandoned', 'backups']);
// A line this long cannot come back from a native ranged read on its own.
const LONG_LINE = RANGE_LIMIT - 16;

// Words a query shares with every document: they never pick a section.
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'what', 'where', 'when', 'how', 'are', 'was', 'not', 'all', 'any', 'into', 'about',
  'que', 'com', 'para', 'por', 'uma', 'umas', 'uns', 'dos', 'das', 'nos', 'nas', 'como', 'onde', 'quando', 'qual', 'quais', 'seu', 'sua', 'mais', 'tem', 'ser', 'esta', 'este', 'isso', 'pelo', 'pela',
  'los', 'las', 'del', 'una', 'para', 'sur', 'les', 'des', 'une', 'dans', 'pour'
]);

function fold(value) {
  return String(value == null ? '' : value).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function kindOf(file) {
  const ext = path.extname(String(file || '')).toLowerCase();
  if (ext === '.md' || ext === '.markdown' || ext === '.mdx') return 'markdown';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.json' || ext === '.jsonl') return 'json';
  return 'text';
}

function splitLines(text) {
  return String(text == null ? '' : text).split(/\r?\n/);
}

/** Characters lines start..end (1-based, inclusive) return, newlines counted. */
function rangeChars(lines, start, end) {
  let total = 0;
  const last = Math.min(end, lines.length);
  for (let i = Math.max(1, start); i <= last; i += 1) total += lines[i - 1].length + 1;
  return total;
}

function kchars(chars) {
  return chars >= 1000 ? `${Math.round(chars / 100) / 10}k` : String(chars);
}

/** Line numbers longer than one read, in file order. */
function longLinesOf(lines) {
  const out = [];
  lines.forEach((line, index) => { if (line.length > LONG_LINE) out.push(index + 1); });
  return out;
}

// ─── Outline ─────────────────────────────────────────────────────────────────

function markdownEntries(text, lines) {
  const entries = outlineMarkdown(text).map((section) => ({
    start: section.start_line,
    end: section.end_line,
    level: section.heading === '(preamble)' ? 1 : section.level,
    title: section.heading,
    chars: rangeChars(lines, section.start_line, section.end_line)
  }));
  // A section too large for one read is mapped one level deeper (####), so a
  // 40k-char "Acceptance criteria" still has places to start from.
  const deeper = [];
  for (const entry of entries) {
    if (entry.chars <= RANGE_LIMIT) continue;
    let fence = false;
    const starts = [];
    for (let i = entry.start; i <= entry.end; i += 1) {
      const line = lines[i - 1] || '';
      if (/^\s*(```|~~~)/.test(line)) fence = !fence;
      const heading = !fence && /^####\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) starts.push({ start: i, title: heading[1].trim() });
    }
    starts.forEach((item, index) => {
      const end = index + 1 < starts.length ? starts[index + 1].start - 1 : entry.end;
      deeper.push({ start: item.start, end, level: 4, title: item.title, chars: rangeChars(lines, item.start, end) });
    });
  }
  return [...entries, ...deeper].sort((a, b) => a.start - b.start || a.level - b.level);
}

const HTML_LANDMARK = /<(h[1-3]|section|main|header|footer|nav|aside|article|dialog|template|form|script|style)\b([^>]*)>/i;
const RAW_TAG = /<(\/?)(script|style)\b[^>]*>/gi;

function attribute(attrs, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i').exec(attrs || '');
  return match ? match[1].trim() : '';
}

/** The raw-text element (script/style) still open at the end of `line`, given the one open at its start. */
function rawElementAfter(line, open) {
  let state = open;
  RAW_TAG.lastIndex = 0;
  let match;
  while ((match = RAW_TAG.exec(line))) {
    const tag = match[2].toLowerCase();
    if (state) { if (match[1] === '/' && tag === state) state = null; } else if (match[1] !== '/') state = tag;
  }
  return state;
}

/**
 * Line blocks of `from..to` — TEXT_BLOCK_LINES lines each, or, with
 * `fitRead`, as many as one read holds — each named by its first non-empty line.
 */
function lineBlocks(lines, from, to, level, { fitRead = false } = {}) {
  const blocks = [];
  let start = from;
  while (start <= to) {
    let end = start;
    let chars = lines[start - 1].length + 1;
    while (end < to && end - start + 1 < TEXT_BLOCK_LINES && (!fitRead || chars + lines[end].length + 1 <= RANGE_LIMIT)) {
      chars += lines[end].length + 1;
      end += 1;
    }
    const first = lines.slice(start - 1, end).find((line) => line.trim()) || '';
    blocks.push({ start, end, level, title: first.trim().slice(0, 60), chars });
    start = end + 1;
  }
  return blocks;
}

function htmlEntries(lines) {
  const marks = [];
  let open = null;
  lines.forEach((line, index) => {
    // Inside a <script> or a <style> a tag is text — a template string, a
    // selector — never a landmark of the page.
    const inside = open;
    open = rawElementAfter(line, open);
    if (inside) return;
    const match = HTML_LANDMARK.exec(line);
    if (!match) return;
    const tag = match[1].toLowerCase();
    const attrs = match[2] || '';
    let title = '';
    if (/^h[1-3]$/.test(tag)) {
      const inner = line.slice(match.index + match[0].length).split(new RegExp(`</${tag}>`, 'i'))[0];
      title = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    }
    const named = attribute(attrs, 'data-screen') || attribute(attrs, 'data-view') || attribute(attrs, 'id') || attribute(attrs, 'aria-label');
    const label = title || named || (attribute(attrs, 'class').split(/\s+/)[0] || '');
    marks.push({ start: index + 1, level: tag === 'h3' ? 3 : (tag === 'h1' ? 1 : 2), title: `<${tag}>${label ? ` ${label}` : ''}`, raw: tag === 'script' || tag === 'style' });
  });
  if (marks.length > 0 && marks[0].start > 1) {
    const hasHead = lines.slice(0, marks[0].start - 1).some((line) => /<head\b/i.test(line));
    marks.unshift({ start: 1, level: 2, title: hasHead ? '<head>' : '(top)' });
  }
  const entries = [];
  marks.forEach((mark, index) => {
    const end = index + 1 < marks.length ? marks[index + 1].start - 1 : lines.length;
    const entry = { start: mark.start, end, level: mark.level, title: mark.title, chars: rangeChars(lines, mark.start, end) };
    entries.push(entry);
    // A script or a style larger than one read is mapped in line blocks, the way plain text is.
    if (mark.raw && entry.chars > RANGE_LIMIT && end > entry.start) entries.push(...lineBlocks(lines, entry.start + 1, end, 3, { fitRead: true }));
  });
  return entries;
}

// The objects of a pretty-printed array (lines from..to), each named by its
// id/slug/name/title/key when it has one: `--id=OBS-…` lands on one object.
function jsonElements(lines, from, to, indent) {
  const open = new RegExp(`^\\s{${indent}}[{[]`);
  const member = new RegExp(`^\\s{${indent + 2}}"(?:id|slug|name|title|key)"\\s*:\\s*"([^"]*)"`);
  const starts = [];
  for (let i = from; i <= to; i += 1) if (open.test(lines[i - 1] || '')) starts.push(i);
  return starts.map((start, index) => {
    const end = index + 1 < starts.length ? starts[index + 1] - 1 : to;
    let title = '';
    for (let i = start; i <= end && !title; i += 1) {
      const match = member.exec(lines[i - 1] || '');
      if (match) title = match[1].slice(0, 80);
    }
    return { start, end, level: 3, title: title || `[${index}]`, chars: rangeChars(lines, start, end) };
  });
}

function jsonEntries(lines) {
  const keyLines = [];
  lines.forEach((line, index) => {
    const match = /^(\s*)"((?:[^"\\]|\\.)+)"\s*:/.exec(line);
    if (match) keyLines.push({ index, indent: match[1].length, key: match[2], rest: line.slice(match[0].length).trim() });
  });
  if (keyLines.length === 0) return [];
  const top = Math.min(...keyLines.map((item) => item.indent));
  const topKeys = keyLines.filter((item) => item.indent === top);
  const entries = [];
  topKeys.forEach((item, index) => {
    const start = item.index + 1;
    const end = index + 1 < topKeys.length ? topKeys[index + 1].index : lines.length;
    let title = item.key;
    if (item.rest.startsWith('[')) {
      const elements = jsonElements(lines, start + 1, end, top + 2);
      title = `${item.key} [${elements.length} entries]`;
      entries.push(...elements);
    }
    entries.push({ start, end, level: 2, title, chars: rangeChars(lines, start, end) });
  });
  return entries.sort((a, b) => a.start - b.start || a.level - b.level);
}

function blockEntries(lines) {
  return lineBlocks(lines, 1, lines.length, 2);
}

/** Entries `{ start, end, level, title, chars }` in file order; parents and their deeper parts overlap. */
function outlineOf(text, kind) {
  const lines = splitLines(text);
  let entries = [];
  if (kind === 'markdown') entries = markdownEntries(text, lines);
  else if (kind === 'html') entries = htmlEntries(lines);
  else if (kind === 'json') entries = jsonEntries(lines);
  // No structure, or one part as large as the file: fixed line blocks still
  // give every read a place to start.
  const useful = entries.length > 1 || (entries.length === 1 && entries[0].chars <= RANGE_LIMIT);
  return useful ? entries : blockEntries(lines);
}

/** Entries that contain no other entry — the parts a search ranks. */
function leafEntries(entries) {
  return entries.filter((entry) => !entries.some((other) => other !== entry
    && other.start >= entry.start && other.end <= entry.end
    && (other.start !== entry.start || other.end !== entry.end)));
}

function entryLabel(entry, kind) {
  if (kind === 'markdown' && entry.title !== '(preamble)') return `${'#'.repeat(entry.level)} ${entry.title}`;
  return entry.title;
}

/** A path as a shell argument: quoted when it has whitespace. */
function quotePath(file) {
  return /\s/.test(file) ? `"${file}"` : file;
}

/** The outline as lines `start-end · size · title`, at most `limit`, the largest-level ones kept first. */
function formatOutline(entries, kind, { limit = MAX_OUTLINE, indent = '  ', file = null } = {}) {
  let shown = entries;
  if (shown.length > limit) {
    const shallow = shown.filter((entry) => entry.level <= 2);
    shown = (shallow.length > 0 && shallow.length <= limit ? shallow : shallow.slice(0, limit));
    if (shown.length === 0) shown = entries.slice(0, limit);
  }
  const lines = shown.map((entry) => `${indent}${entry.start}-${entry.end} · ${kchars(entry.chars)} · ${entryLabel(entry, kind)}`);
  if (entries.length > shown.length) lines.push(`${indent}+${entries.length - shown.length} more parts — aioson read:find ${file ? quotePath(file) : '<file>'} --query="<words>"`);
  return lines;
}

function idPattern(id) {
  // A function replacer: a `$&` in a replacement string is easy to mangle in an edit.
  const escaped = String(id).trim().replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`);
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'iu');
}

// ─── Find ────────────────────────────────────────────────────────────────────

function termsOf(query) {
  const raw = String(query || '').split(/[^\p{L}\p{N}_-]+/u).map((term) => term.replace(/^-+|-+$/g, '')).filter(Boolean);
  const terms = raw.map(fold).filter((term) => (term.length >= 3 || /\d/.test(term)) && !STOP_WORDS.has(term));
  return [...new Set(terms)];
}

function countIn(haystack, term) {
  const pattern = idPattern(term);
  let count = 0;
  for (const line of haystack) if (pattern.test(line)) count += 1;
  return count;
}

function hitText(line, terms) {
  const flat = line.replace(/\s+/g, ' ').trim();
  if (flat.length <= HIT_CHARS) return flat;
  const folded = fold(flat);
  const at = Math.max(0, Math.min(...terms.map((term) => folded.indexOf(term)).filter((index) => index >= 0)) - 40);
  return `${at > 0 ? '…' : ''}${flat.slice(at, at + HIT_CHARS)}…`;
}

/** How a part (its folded heading and lines) matches the terms: `{ matched, score }`, or null when that is no reason to read it. */
function entryScore(terms, heading, body) {
  const matched = [];
  let score = 0;
  for (const term of terms) {
    const inHeading = idPattern(term).test(heading);
    const count = countIn(body, term);
    if (!inHeading && count === 0) continue;
    matched.push(term);
    score += (inHeading ? 3 : 0) + Math.min(count, 5);
  }
  if (matched.length === 0) return null;
  // Two distinct terms, or one in the heading, or a one-term query: a single
  // body mention of one common word is not a reason to read a part.
  if (terms.length > 1 && matched.length < 2 && !matched.some((term) => idPattern(term).test(heading))) return null;
  return { matched, score };
}

/** Up to MAX_HITS numbered lines of a part that name a matched term. */
function entryHits(entry, lines, foldedLines, matched) {
  const hits = [];
  for (let i = entry.start; i <= entry.end && hits.length < MAX_HITS; i += 1) {
    if (matched.some((term) => idPattern(term).test(foldedLines[i - 1]))) hits.push({ line: i, text: hitText(lines[i - 1], matched) });
  }
  return hits;
}

/** Ranked parts of one text that hold the query's terms, each with up to MAX_HITS numbered lines. */
function findIn(text, kind, query, { limit = 5 } = {}) {
  const terms = termsOf(query);
  if (terms.length === 0) return { terms, matches: [], total: 0, error: 'no_terms' };
  const lines = splitLines(text);
  const foldedLines = lines.map(fold);
  const scored = [];
  for (const entry of leafEntries(outlineOf(text, kind))) {
    const found = entryScore(terms, fold(entry.title), foldedLines.slice(entry.start - 1, entry.end));
    if (!found) continue;
    const { matched, score } = found;
    scored.push({ title: entryLabel(entry, kind), start: entry.start, end: entry.end, chars: entry.chars, matched, score, hits: entryHits(entry, lines, foldedLines, matched) });
  }
  // The part holding more of the query's distinct terms first, then the denser one, then the smaller.
  scored.sort((a, b) => b.matched.length - a.matched.length || b.score - a.score || a.chars - b.chars);
  return { terms, matches: scored.slice(0, limit), total: scored.length };
}

// An archive folder's documents are counted, never read, and the count stops here.
const ARCHIVE_COUNT_CAP = 100000;

function isDocumentName(name) {
  return FOLDER_KINDS.has(path.extname(name).toLowerCase());
}

/** The documents of one folder's entries (its subfolders pushed on `stack`), node_modules and .git left out. */
function countEntries(items, start, stack) {
  let seen = 0;
  for (const item of items) {
    if (item.name === 'node_modules' || item.name === '.git') continue;
    if (item.isDirectory()) stack.push(path.join(item.parentPath || item.path || start, item.name));
    else if (item.isFile() && isDocumentName(item.name)) seen += 1;
  }
  return seen;
}

/** The documents under an archive folder, at most about ARCHIVE_COUNT_CAP. */
function countDocuments(start) {
  const stack = [start];
  let seen = 0;
  while (stack.length > 0 && seen < ARCHIVE_COUNT_CAP) {
    let items;
    try { items = fs.readdirSync(stack.pop(), { withFileTypes: true }); } catch { continue; }
    seen += countEntries(items, start, stack);
  }
  return seen;
}

/** A folder's own documents, in name order, up to MAX_FOLDER_FILES in the walk; the rest counted in `walk.over`. */
function takeDocuments(current, items, walk) {
  for (const item of items) {
    if (!item.isFile() || !isDocumentName(item.name)) continue;
    if (walk.files.length < MAX_FOLDER_FILES) walk.files.push(path.join(current, item.name));
    else walk.over += 1;
  }
}

/** A folder's subfolders queued for the walk; an archive one only counted, unless `all`. */
function queueFolders(current, items, walk, all) {
  for (const item of items) {
    if (!item.isDirectory() || item.name === 'node_modules' || item.name === '.git') continue;
    const full = path.join(current, item.name);
    if (!all && ARCHIVE_DIRS.has(item.name.toLowerCase())) { walk.archived += countDocuments(full); continue; }
    walk.queue.push(full);
  }
}

/**
 * The document files under a folder, breadth first — the folder's own files
 * before any subfolder's — at most MAX_FOLDER_FILES. node_modules and .git are
 * never entered; the archive folders (done/, _archived/, abandoned/,
 * backups/) only with `all`. Returns `{ files, archived, over }`: the
 * documents left in archive folders and past the cap (counted, not read).
 */
function folderFiles(dir, { all = false } = {}) {
  const walk = { files: [], archived: 0, over: 0, queue: [dir] };
  while (walk.queue.length > 0) {
    const current = walk.queue.shift();
    let items;
    try { items = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    takeDocuments(current, items, walk);
    queueFolders(current, items, walk, all);
  }
  return { files: walk.files, archived: walk.archived, over: walk.over };
}

/** The text of a document file, or `{ error }` (missing, a folder, too large, binary). */
function readDocument(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return { error: 'not_found' }; }
  if (!stat.isFile()) return { error: 'not_a_file' };
  if (stat.size > MAX_READ_BYTES) return { error: 'too_large', bytes: stat.size };
  // A file another process holds (EBUSY/EACCES on Windows) is one file this
  // read cannot see — thrown, it aborted a whole folder search.
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) { return { error: 'unreadable', code: err && err.code ? err.code : null }; }
  if (text.includes('\u0000')) return { error: 'binary' };
  return { text, kind: kindOf(file) };
}

// The section reader (read-section.js) and the guard's refusal (read-refusal.js)
// build on this module and are required from their own files.
module.exports = {
  RANGE_LIMIT,
  MAX_FOLDER_FILES,
  ARCHIVE_DIRS,
  fold,
  kindOf,
  splitLines,
  kchars,
  outlineOf,
  formatOutline,
  termsOf,
  findIn,
  folderFiles,
  readDocument,
  longLinesOf,
  quotePath,
  entryLabel,
  idPattern
};
