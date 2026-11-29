'use strict';

/**
 * read:section — the lines of a part, numbered, one answer at most
 * RANGE_LIMIT chars. A line longer than that is cut by column and the answer
 * says where its rest continues (`next` + `next_col`, the `--from-col` of the
 * next call); a long data: URI is shown as its head and its size, so the
 * markup around an embedded image or font fits one read. `next` lists every
 * line not yet printed, across all the parts an id was found in.
 */

const { RANGE_LIMIT, fold, splitLines, outlineOf, entryLabel, idPattern } = require('./read-tools');

// A data: URI whose payload is at least this long is shown as its head and size.
const DATA_URI = /data:[a-z][\w.+-]*\/[\w.+-]+(?:;[\w.+-]+(?:=[\w.+%-]*)?)*,[A-Za-z0-9+/=%._~-]{200,}/gi;
const DATA_URI_KEEP = 16;
// Room kept at the end of an answer for the marker of a cut line.
const MARKER_ROOM = 32;
// Past this an answer stops before a long line rather than starting it with a sliver.
const MIN_LINE_PIECE = 2000;

/**
 * `--lines`: `A-B`, `A`, `A-` / `A-end` (to the last line), or a list of
 * them, `A-B,C-D` — the form `next` takes when an answer stops inside one of
 * several parts. `{ ranges }` or `{ error }`: `bad_lines` for a malformed
 * value, `lines_out_of_range` when a range starts past the last line.
 */
function parseLineList(value, total) {
  const items = String(value == null ? '' : value).split(',').map((item) => item.trim());
  if (items.length === 0 || items.some((item) => !item)) return { error: 'bad_lines' };
  const ranges = [];
  for (const item of items) {
    const match = /^(\d+)\s*(?:[-:]\s*(\d+|\$|end)?)?$/i.exec(item);
    if (!match) return { error: 'bad_lines' };
    const start = Math.max(1, Number(match[1]));
    let end = start;
    if (match[2] !== undefined) end = /^\d+$/.test(match[2]) ? Number(match[2]) : total;
    else if (/[-:]\s*$/.test(item)) end = total;
    if (end < start) return { error: 'bad_lines' };
    if (start > total) return { error: 'lines_out_of_range' };
    ranges.push([start, Math.min(end, total)]);
  }
  return { ranges };
}

/** The first range of `--lines`, or null (kept for callers of the single-range form). */
function parseLines(value, total) {
  const parsed = parseLineList(value, total);
  return parsed.ranges ? { start: parsed.ranges[0][0], end: parsed.ranges[0][1] } : null;
}

/** `[[a,b],[c,c]]` → `a-b,c` (an open end, from a streamed file, prints as `a-`). */
function formatRanges(ranges) {
  return ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${Number.isFinite(b) ? b : ''}`)).join(',');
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

/** `raw` from index `from` as pieces: plain text, and long data: URIs shown as their head and size. */
function linePieces(raw, from, abbreviate) {
  const pieces = [];
  let at = from;
  if (abbreviate) {
    const pattern = new RegExp(DATA_URI.source, 'gi');
    pattern.lastIndex = from;
    let match;
    while ((match = pattern.exec(raw))) {
      if (match.index > at) pieces.push({ raw: raw.slice(at, match.index), shown: null });
      const head = match[0].slice(0, match[0].indexOf(',') + 1 + DATA_URI_KEEP);
      pieces.push({ raw: match[0], shown: `${head}…[+${(match[0].length - head.length).toLocaleString('en-US')} chars of data: URI]` });
      at = match.index + match[0].length;
    }
  }
  if (at < raw.length) pieces.push({ raw: raw.slice(at), shown: null });
  return pieces;
}

/**
 * The text a line shows from index `from`, at most `budget` chars: `{ shown,
 * end, abbreviated }`, `end` the index of the first char not shown
 * (raw.length when the line is complete). A shortened URI is never split.
 */
function renderLine(raw, from, budget, abbreviate) {
  let shown = '';
  let end = from;
  let abbreviated = 0;
  for (const piece of linePieces(raw, from, abbreviate)) {
    const text = piece.shown == null ? piece.raw : piece.shown;
    if (shown.length + text.length <= budget) {
      shown += text;
      end += piece.raw.length;
      if (piece.shown != null) abbreviated += 1;
      continue;
    }
    if (piece.shown == null) {
      let take = Math.max(0, budget - shown.length);
      // Never end a piece on half of a surrogate pair.
      if (take > 0 && /[\uD800-\uDBFF]/.test(piece.raw[take - 1])) take -= 1;
      shown += piece.raw.slice(0, take);
      end += take;
    }
    break;
  }
  return { shown, end, abbreviated };
}

/** A line of `lines` as `{ text, length }`: a streamed file keeps only the part an answer can show. */
function lineAt(lines, n) {
  const value = lines[n - 1];
  if (typeof value === 'string') return { text: value, length: value.length };
  return value && typeof value.text === 'string' ? value : { text: '', length: 0 };
}

/**
 * Numbered lines of the ranges, at most `limit` chars in all. Where it stops,
 * `next` lists every line still unprinted (`172-195,239-313`) and `next_col`
 * the column the first of them resumes from when a long line was cut.
 */
function renderRanges(lines, ranges, { limit = RANGE_LIMIT, fromCol = 1, abbreviate = true } = {}) {
  const out = [];
  let used = 0;
  let abbreviated = 0;
  const stop = (line, index, r) => ({
    text: out.join('\n'),
    truncated: true,
    next: formatRanges([[line, ranges[r][1]], ...ranges.slice(r + 1)]),
    next_col: index > 0 ? index + 1 : null,
    abbreviated
  });
  for (let r = 0; r < ranges.length; r += 1) {
    const [start, end] = ranges[r];
    if (r > 0 && out.length > 0) { out.push('…'); used += 2; }
    for (let i = start; i <= end; i += 1) {
      const { text, length } = lineAt(lines, i);
      const from = r === 0 && i === start ? Math.min(Math.max(0, Math.floor(Number(fromCol) || 1) - 1), length) : 0;
      const prefix = `${i}\t`;
      const room = limit - used - prefix.length - 1;
      const whole = renderLine(text, from, Infinity, abbreviate);
      const complete = text.length === length;
      if (complete && whole.shown.length <= room) {
        out.push(prefix + whole.shown);
        used += prefix.length + whole.shown.length + 1;
        abbreviated += whole.abbreviated;
        continue;
      }
      // It does not fit what is left: stop before it when a fresh answer holds
      // it (or what is left is a sliver); otherwise cut it here by column.
      const fresh = limit - prefix.length - 1;
      if (out.length > 0 && ((complete && whole.shown.length <= fresh) || room < MIN_LINE_PIECE)) return stop(i, from, r);
      const part = renderLine(text, from, Math.max(1, room - MARKER_ROOM), abbreviate);
      if (part.end <= from && out.length > 0) return stop(i, from, r);
      const rest = length - part.end;
      out.push(`${prefix}${part.shown} …[+${rest.toLocaleString('en-US')} chars]`);
      abbreviated += part.abbreviated;
      return stop(i, part.end, r);
    }
  }
  return { text: out.join('\n'), truncated: false, next: null, next_col: null, abbreviated };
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
 * @param {{ lines?: string, heading?: string, id?: string, fromCol?: number, raw?: boolean }} by
 *   `fromCol` resumes the first line of `lines` at that column (an answer's
 *   `next_col`); `raw` prints data: URIs whole.
 */
function sectionOf(text, kind, by = {}) {
  const lines = splitLines(text);
  const base = { chars: text.length, lines: lines.length };
  const render = (ranges, fromCol = 1) => renderRanges(lines, ranges, { fromCol, abbreviate: !by.raw });
  if (by.lines) {
    const parsed = parseLineList(by.lines, lines.length);
    if (parsed.error) return { ...base, error: parsed.error };
    return { ...base, ranges: parsed.ranges, ...render(parsed.ranges, by.fromCol) };
  }
  const entries = outlineOf(text, kind);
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
      ...render([[first.start, first.end]])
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
    return { ...base, hits, ranges: merged, headings: merged.map(([start]) => headingAt(entries, start, kind)), ...render(merged) };
  }
  return { ...base, error: 'nothing_to_read' };
}

module.exports = { parseLineList, parseLines, formatRanges, renderLine, renderRanges, sectionOf };
