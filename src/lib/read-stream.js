'use strict';

/**
 * Files too large to hold in memory (a 225 MB runtime log, a minified JSON
 * of one line): walked line by line in chunks, keeping of each line only the
 * window an answer can show. Used by read:section --lines past the 20 MB
 * document limit and by the read guard to measure a range of a file past the
 * size it maps (src/lib/read-guard.js).
 */

const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const { RANGE_LIMIT } = require('./read-tools');
const { lineItem, renderRanges } = require('./read-section');

/** Feeds one decoded chunk to the walk, line by line: false when `endLine` stopped it. */
function feedChunk(chunk, take, endLine) {
  let start = 0;
  for (;;) {
    const nl = chunk.indexOf('\n', start);
    if (nl < 0) { take(chunk.slice(start)); return true; }
    take(chunk.slice(start, nl));
    if (!endLine()) return false;
    start = nl + 1;
  }
}

/**
 * `keep(n)` answers `{ from, size }` — the window of line n to keep — or null.
 * `visit(n, kept, length)` runs at each line's end (length in UTF-16 units,
 * a trailing CR not counted, as splitLines counts) and returns false to stop.
 * Reading stops after `maxBytes` too. Returns `{ lines, complete, bytes }`:
 * `complete` when the end of the file was reached.
 */
function walkLines(file, { keep = () => null, visit = () => true, maxBytes = Infinity, chunkBytes = 1 << 20 } = {}) {
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(chunkBytes);
  const decoder = new StringDecoder('utf8');
  let n = 1;
  let length = 0;
  let kept = '';
  let window = keep(1);
  let last = '';
  let bytes = 0;
  const take = (piece) => {
    if (!piece) return;
    if (window) {
      const from = Math.max(window.from, length);
      const to = Math.min(window.from + window.size, length + piece.length);
      if (to > from) kept += piece.slice(from - length, to - length);
    }
    length += piece.length;
    last = piece[piece.length - 1];
  };
  const endLine = () => {
    let full = length;
    if (last === '\r') {
      full -= 1;
      if (kept.endsWith('\r') && window && window.from + window.size >= length) kept = kept.slice(0, -1);
    }
    const goOn = visit(n, kept, full) !== false;
    n += 1;
    length = 0;
    kept = '';
    last = '';
    window = keep(n);
    return goOn;
  };
  try {
    for (;;) {
      const read = bytes < maxBytes ? fs.readSync(fd, buffer, 0, chunkBytes, null) : 0;
      bytes += read;
      const chunk = read > 0 ? decoder.write(buffer.subarray(0, read)) : decoder.end();
      if (!feedChunk(chunk, take, endLine)) return { lines: n - 1, complete: false, bytes };
      if (read === 0) {
        if (bytes >= maxBytes) return { lines: n - 1, complete: false, bytes };
        endLine();
        return { lines: n - 1, complete: true, bytes };
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** `--lines` of a file whose last line is unknown: `[[a, b]]` in file order, an open end as Infinity, or `{ error }`. */
function openRanges(value) {
  const ranges = [];
  for (const item of String(value || '').split(',').map((part) => part.trim())) {
    const range = lineItem(item, Infinity);
    if (!range || range[1] < range[0]) return { error: 'bad_lines' };
    ranges.push(range);
  }
  return ranges.length > 0 ? { ranges: ranges.sort((a, b) => a[0] - b[0]) } : { error: 'bad_lines' };
}

/**
 * read:section --lines on a file too large to hold: the same answer as
 * sectionOf (numbered, capped at RANGE_LIMIT, `next`/`next_col`), reading only
 * as far as the answer reaches.
 */
function sectionOfLargeFile(file, by = {}) {
  const parsed = openRanges(by.lines);
  if (parsed.error) return { error: parsed.error };
  const wanted = parsed.ranges;
  const first = wanted[0][0];
  const lastEnd = Math.max(...wanted.map(([, end]) => end));
  const offset = Math.max(1, Math.floor(Number(by.fromCol) || 1)) - 1;
  const inRange = (n) => wanted.some(([a, b]) => n >= a && n <= b);
  const lines = [];
  let held = 0;
  const walked = walkLines(file, {
    keep: (n) => (inRange(n) ? { from: n === first ? offset : 0, size: RANGE_LIMIT + 1 } : null),
    visit: (n, kept, length) => {
      if (inRange(n)) {
        // The first line is kept from its resume column: its length counts from there.
        lines[n - 1] = { text: kept, length: Math.max(0, length - (n === first ? offset : 0)) };
        held += kept.length + 1;
        if (held > RANGE_LIMIT * 2) return false; // past what one answer can show
      }
      return n < lastEnd;
    }
  });
  if (walked.complete && first > walked.lines) return { error: 'lines_out_of_range', lines: walked.lines };
  const total = walked.complete ? walked.lines : Infinity;
  const ranges = wanted.map(([a, b]) => [a, Math.min(b, total)]).filter(([a, b]) => b >= a);
  const rendered = renderRanges(lines, ranges, { fromCol: 1, abbreviate: !by.raw });
  // The resume column is the line's own, not the kept window's.
  if (rendered.next_col && Number(String(rendered.next).split(/[-,]/)[0]) === first) rendered.next_col += offset;
  return { chars: null, lines: walked.complete ? walked.lines : null, ranges, ...rendered };
}

/**
 * The length of each line of a file, read in chunks: `{ lengths, complete }`.
 * Stops after `maxLines` lines or `maxBytes` bytes; never holds the text.
 */
function lineLengths(file, { maxLines = Infinity, maxBytes = Infinity } = {}) {
  const lengths = [];
  const walked = walkLines(file, {
    maxBytes,
    visit: (n, kept, length) => { lengths.push(length); return n < maxLines; }
  });
  return { lengths, complete: walked.complete || lengths.length >= maxLines };
}

/** The lengths of the last `count` lines of a file, read backwards from its end, or null past `maxBytes`. */
function tailLengths(file, count, { maxBytes = 64 * 1024 * 1024 } = {}) {
  // `tail -n 0` prints nothing; slice(-0) would have measured every line walked.
  if (!(count > 0)) return [];
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const block = 1 << 20;
    let position = size;
    let chunks = [];
    let newlines = 0;
    while (position > 0 && size - position < maxBytes) {
      const length = Math.min(block, position);
      position -= length;
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, position);
      chunks.unshift(buffer);
      for (let i = 0; i < buffer.length; i += 1) if (buffer[i] === 10) newlines += 1;
      if (newlines > count) break;
    }
    if (position > 0 && newlines <= count) return null;
    const text = Buffer.concat(chunks).toString('utf8');
    chunks = null;
    const lines = text.split(/\r?\n/);
    // A final newline ends the last line; it opens no new one. Counted as a
    // line, the empty piece shifted the window by one: `tail -n 1` of a file
    // whose last line is huge measured 0 and the read guard let it through.
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    // The first piece may start mid-line when the walk stopped early: drop it.
    const usable = position > 0 ? lines.slice(1) : lines;
    return usable.slice(-count).map((line) => line.length);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { sectionOfLargeFile, lineLengths, tailLengths };
