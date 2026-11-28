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
 * 1-based and inclusive — the numbers Read's offset/limit takes.
 */

const fs = require('node:fs');
const path = require('node:path');
const { outlineMarkdown } = require('./section-focus');

// A file above WHOLE_LIMIT is large (the same threshold context:brief uses to
// point at sections); one read of a large file returns at most RANGE_LIMIT.
const WHOLE_LIMIT = 8000;
const RANGE_LIMIT = 12000;
const MAX_OUTLINE = 40;
const MAX_HITS = 3;
const HIT_CHARS = 200;
const TEXT_BLOCK_LINES = 150;
const MAX_READ_BYTES = 20 * 1024 * 1024;
const MAX_FOLDER_FILES = 400;
const FOLDER_KINDS = new Set(['.md', '.markdown', '.mdx', '.html', '.htm', '.json', '.jsonl', '.txt', '.yaml', '.yml', '.csv']);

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

function attribute(attrs, name) {
  const match = new RegExp(`\\b${name}\\s*=\\s*["']([^"']+)["']`, 'i').exec(attrs || '');
  return match ? match[1].trim() : '';
}

function htmlEntries(lines) {
  const marks = [];
  lines.forEach((line, index) => {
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
    marks.push({ start: index + 1, level: tag === 'h3' ? 3 : (tag === 'h1' ? 1 : 2), title: `<${tag}>${label ? ` ${label}` : ''}` });
  });
  if (marks.length > 0 && marks[0].start > 1) marks.unshift({ start: 1, level: 2, title: '<head>' });
  return marks.map((mark, index) => {
    const end = index + 1 < marks.length ? marks[index + 1].start - 1 : lines.length;
    return { ...mark, end, chars: rangeChars(lines, mark.start, end) };
  });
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
  const entries = [];
  for (let start = 1; start <= lines.length; start += TEXT_BLOCK_LINES) {
    const end = Math.min(lines.length, start + TEXT_BLOCK_LINES - 1);
    const first = lines.slice(start - 1, end).find((line) => line.trim()) || '';
    entries.push({ start, end, level: 2, title: first.trim().slice(0, 60), chars: rangeChars(lines, start, end) });
  }
  return entries;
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

/** The outline as lines `start-end · size · title`, at most `limit`, the largest-level ones kept first. */
function formatOutline(entries, kind, { limit = MAX_OUTLINE, indent = '  ' } = {}) {
  let shown = entries;
  if (shown.length > limit) {
    const shallow = shown.filter((entry) => entry.level <= 2);
    shown = (shallow.length > 0 && shallow.length <= limit ? shallow : shallow.slice(0, limit));
    if (shown.length === 0) shown = entries.slice(0, limit);
  }
  const lines = shown.map((entry) => `${indent}${entry.start}-${entry.end} · ${kchars(entry.chars)} · ${entryLabel(entry, kind)}`);
  if (entries.length > shown.length) lines.push(`${indent}+${entries.length - shown.length} more parts — aioson read:find <file> --query="<words>"`);
  return lines;
}

// ─── Section ─────────────────────────────────────────────────────────────────

function parseLines(value, total) {
  const match = /^\s*(\d+)\s*(?:[-:,]\s*(\d+|\$|end)?)?\s*$/i.exec(String(value || ''));
  if (!match) return null;
  const start = Math.max(1, Number(match[1]));
  let end = start;
  if (match[2] !== undefined) end = /^\d+$/.test(match[2]) ? Number(match[2]) : total;
  else if (/[-:,]\s*$/.test(String(value))) end = total;
  if (end < start) return null;
  return { start, end: Math.min(end, total) };
}

function idPattern(id) {
  const escaped = String(id).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^\\p{L}\\p{N}_-])${escaped}(?![\\p{L}\\p{N}_-])`, 'iu');
}

/** The smallest entry around `line` that fits one read, or null. */
function enclosing(entries, line) {
  return entries
    .filter((entry) => entry.start <= line && entry.end >= line && entry.chars <= RANGE_LIMIT)
    .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0] || null;
}

function headingAt(entries, line, kind) {
  const around = entries.filter((entry) => entry.start <= line && entry.end >= line).sort((a, b) => b.level - a.level)[0];
  return around ? entryLabel(around, kind) : '';
}

function mergeRanges(ranges) {
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
    else merged.push(range.slice());
  }
  return merged;
}

/** Numbered lines of the ranges, stopping at RANGE_LIMIT chars; `next` says where the rest starts. */
function renderRanges(lines, ranges, limit = RANGE_LIMIT) {
  const out = [];
  let used = 0;
  let next = null;
  for (let r = 0; r < ranges.length && next === null; r += 1) {
    const [start, end] = ranges[r];
    if (r > 0) out.push('…');
    for (let i = start; i <= end; i += 1) {
      const row = `${i}\t${lines[i - 1]}`;
      if (used + row.length + 1 > limit && out.length > 0) {
        next = `${i}-${end}`;
        break;
      }
      out.push(row);
      used += row.length + 1;
    }
  }
  return { text: out.join('\n'), truncated: next !== null, next };
}

/** A table row's header (its first two lines) plus the row, or null when the line is not in a table. */
function tableRange(lines, line) {
  if (!/^\s*\|/.test(lines[line - 1] || '')) return null;
  let start = line;
  while (start > 1 && /^\s*\|/.test(lines[start - 2] || '')) start -= 1;
  const header = [start, Math.min(start + 1, line)];
  return [header, [line, line]];
}

/**
 * @param {string} text
 * @param {string} kind
 * @param {{ lines?: string, heading?: string, id?: string }} by
 */
function sectionOf(text, kind, by = {}) {
  const lines = splitLines(text);
  const entries = outlineOf(text, kind);
  const base = { chars: text.length, lines: lines.length };
  if (by.lines) {
    const range = parseLines(by.lines, lines.length);
    if (!range) return { ...base, error: 'bad_lines' };
    return { ...base, ranges: [[range.start, range.end]], ...renderRanges(lines, [[range.start, range.end]]) };
  }
  if (by.heading) {
    const wanted = fold(by.heading).replace(/^#+\s*/, '').trim();
    const titles = entries.map((entry) => ({ entry, title: fold(entry.title).trim() }));
    const pick = titles.filter((item) => item.title === wanted).map((item) => item.entry)
      .concat(titles.filter((item) => item.title !== wanted && item.title.startsWith(wanted)).map((item) => item.entry))
      .concat(titles.filter((item) => !item.title.startsWith(wanted) && item.title.includes(wanted)).map((item) => item.entry));
    if (!wanted || pick.length === 0) return { ...base, error: 'no_heading', outline: entries };
    const [first, ...others] = pick;
    return {
      ...base,
      heading: entryLabel(first, kind),
      ranges: [[first.start, first.end]],
      also: others.slice(0, 5).map((entry) => ({ heading: entryLabel(entry, kind), lines: `${entry.start}-${entry.end}` })),
      ...renderRanges(lines, [[first.start, first.end]])
    };
  }
  if (by.id) {
    const pattern = idPattern(by.id);
    const ranges = [];
    let hits = 0;
    lines.forEach((line, index) => {
      if (!pattern.test(line)) return;
      hits += 1;
      const at = index + 1;
      const table = tableRange(lines, at);
      if (table) { ranges.push(...table); return; }
      const around = enclosing(entries, at);
      ranges.push(around ? [around.start, around.end] : [Math.max(1, at - 15), Math.min(lines.length, at + 15)]);
    });
    if (hits === 0) return { ...base, error: 'no_id' };
    const merged = mergeRanges(ranges);
    return { ...base, hits, ranges: merged, headings: merged.map(([start]) => headingAt(entries, start, kind)), ...renderRanges(lines, merged) };
  }
  return { ...base, error: 'nothing_to_read' };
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

/** Ranked parts of one text that hold the query's terms, each with up to MAX_HITS numbered lines. */
function findIn(text, kind, query, { limit = 5 } = {}) {
  const terms = termsOf(query);
  if (terms.length === 0) return { terms, matches: [], total: 0, error: 'no_terms' };
  const lines = splitLines(text);
  const foldedLines = lines.map(fold);
  const scored = [];
  for (const entry of leafEntries(outlineOf(text, kind))) {
    const heading = fold(entry.title);
    const body = foldedLines.slice(entry.start - 1, entry.end);
    const matched = [];
    let score = 0;
    for (const term of terms) {
      const inHeading = idPattern(term).test(heading);
      const count = countIn(body, term);
      if (!inHeading && count === 0) continue;
      matched.push(term);
      score += (inHeading ? 3 : 0) + Math.min(count, 5);
    }
    if (matched.length === 0) continue;
    // Two distinct terms, or one in the heading, or a one-term query: a single
    // body mention of one common word is not a reason to read a part.
    if (terms.length > 1 && matched.length < 2 && !matched.some((term) => idPattern(term).test(heading))) continue;
    const hits = [];
    for (let i = entry.start; i <= entry.end && hits.length < MAX_HITS; i += 1) {
      if (matched.some((term) => idPattern(term).test(foldedLines[i - 1]))) hits.push({ line: i, text: hitText(lines[i - 1], matched) });
    }
    scored.push({ title: entryLabel(entry, kind), start: entry.start, end: entry.end, chars: entry.chars, matched, score, hits });
  }
  // The part holding more of the query's distinct terms first, then the denser one, then the smaller.
  scored.sort((a, b) => b.matched.length - a.matched.length || b.score - a.score || a.chars - b.chars);
  return { terms, matches: scored.slice(0, limit), total: scored.length };
}

/** The document files under a folder (no node_modules, no .git), at most MAX_FOLDER_FILES. */
function folderFiles(dir) {
  const out = [];
  const walk = (current) => {
    if (out.length >= MAX_FOLDER_FILES) return;
    let items;
    try { items = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      if (out.length >= MAX_FOLDER_FILES) return;
      if (item.name === 'node_modules' || item.name === '.git') continue;
      const full = path.join(current, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile() && FOLDER_KINDS.has(path.extname(item.name).toLowerCase())) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** The text of a document file, or `{ error }` (missing, a folder, too large, binary). */
function readDocument(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return { error: 'not_found' }; }
  if (!stat.isFile()) return { error: 'not_a_file' };
  if (stat.size > MAX_READ_BYTES) return { error: 'too_large', bytes: stat.size };
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes('\u0000')) return { error: 'binary' };
  return { text, kind: kindOf(file) };
}

// ─── The read guard's refusal ────────────────────────────────────────────────

/**
 * What the agent reads instead of the file: its size, the outline with line
 * ranges (so the next Read can name offset/limit at once) and the commands.
 */
// How each harness reads a line range with its own file tool (Codex has none: the command is it).
const RANGED_READ = {
  claude: '- Read with offset/limit on the lines below (that is also how you read the part you are about to edit), or',
  opencode: '- read with offset/limit on the lines below (that is also how you read the part you are about to edit), or',
  antigravity: '- view_file with StartLine/EndLine on the lines below (that is also how you read the part you are about to edit), or',
  codex: '- aioson read:section <file> --lines=A-B on the lines below (it prints them numbered), or'
};

function refusalText({ rel, text, kind, returned = null, host = 'claude' }) {
  const entries = outlineOf(text, kind);
  const quoted = /\s/.test(rel) ? `"${rel}"` : rel;
  const asked = returned != null && returned < text.length
    ? `the range you asked returns ${returned.toLocaleString('en-US')} chars`
    : `the whole file is ${text.length.toLocaleString('en-US')} chars`;
  // Measured live: a model that reads "refused" as a security boundary stops
  // instead of reading the part it needs; the first line says it is a size rule.
  return [
    `AIOSON read guard: ${rel} is a large file (${text.length.toLocaleString('en-US')} chars) — ${asked}, and one read here returns at most ${RANGE_LIMIT.toLocaleString('en-US')}. This is a size rule, not a permission one: everything in the file is yours to read, a part at a time. Read only the part you need:`,
    (RANGED_READ[host] || RANGED_READ.claude).replace('<file>', quoted),
    `- aioson read:section ${quoted} --heading="<heading>" | --id=<AC-…|CAP-…|OBS-…> | --lines=A-B`,
    `- aioson read:find ${quoted} --query="<what you need>"`,
    'Outline (lines · size · part):',
    ...formatOutline(entries, kind, { limit: 25 })
  ].join('\n');
}

module.exports = {
  WHOLE_LIMIT,
  RANGE_LIMIT,
  MAX_FOLDER_FILES,
  fold,
  kindOf,
  splitLines,
  rangeChars,
  kchars,
  outlineOf,
  leafEntries,
  formatOutline,
  sectionOf,
  termsOf,
  findIn,
  folderFiles,
  readDocument,
  refusalText,
  parseLines
};
