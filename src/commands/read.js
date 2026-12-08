'use strict';

/**
 * Read only the part of a large file the task needs (lib/read-tools.js):
 *
 *   aioson read:outline <file> [--json]
 *   aioson read:section <file> --heading="<text>" | --id=<ID> | --lines=A-B[,C-D] [--from-col=N] [--raw] [--json]
 *   aioson read:find <file|folder> --query="<words>" [--limit=5] [--all] [--json]
 *
 * The read guard (bin/aioson-read-guard.js) refuses a whole read of a large
 * `.aioson/` data file and points here; any host can call these directly.
 * Line numbers are 1-based and inclusive — the numbers Read's offset/limit take.
 */

const fs = require('node:fs');
const path = require('node:path');
const tools = require('../lib/read-tools');
const { sectionOf } = require('../lib/read-section');
const { ARCHIVE_DIRS } = tools;

const ERRORS = {
  missing_file: 'name the file: aioson read:<outline|section|find> <file>',
  not_found: 'not found',
  not_a_file: 'not a file',
  too_large: 'larger than 20 MB — read a range of it: aioson read:section <file> --lines=A-B',
  binary: 'a binary file, not a document',
  unreadable: 'could not be read (another process may hold it) — try again in a moment',
  bad_lines: '--lines takes A-B, A, A- or a list of them (e.g. --lines=120-188 or --lines=120-188,240-260)',
  lines_out_of_range: 'the file ends before that line',
  bad_from_col: '--from-col takes a column number (the next_col of the previous answer)',
  no_heading: 'no part of the file has that heading',
  no_id: 'the file never names that id',
  nothing_to_read: 'pass --heading="<text>", --id=<ID> or --lines=A-B',
  no_terms: '--query needs words of 3+ letters (or an id)',
  missing_query: 'pass --query="<what you need>"'
};

function shown(file) {
  const rel = path.relative(process.cwd(), file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replace(/\\/g, '/') : file.replace(/\\/g, '/');
}

function fail(logger, options, command, reason, extra = {}) {
  if (!options.json) {
    const detail = reason === 'lines_out_of_range' && extra.lines != null ? ` (it has ${extra.lines} lines)` : '';
    logger.error(`${command} — ${ERRORS[reason] || reason}${detail}`);
  }
  return { ok: false, reason, ...extra, exitCode: 1 };
}

// `--raw` is a switch; written before the file it takes the file as its value.
function fileArg(args, options) {
  if (args[0]) return args[0];
  return typeof options.raw === 'string' ? options.raw : null;
}

// `streamsRange`: the caller reads a line range of a file past the document
// limit by streaming it, so that refusal is not printed.
function openFile(args, logger, options, command, { streamsRange = false } = {}) {
  const raw = fileArg(args, options);
  if (!raw) return { failure: fail(logger, options, command, 'missing_file') };
  const file = path.resolve(process.cwd(), String(raw));
  const doc = tools.readDocument(file);
  if (doc.error === 'too_large' && streamsRange) return { file, error: doc.error };
  if (doc.error) return { file, error: doc.error, failure: fail(logger, options, command, doc.error, { file: shown(file) }) };
  return { file, doc };
}

async function runReadOutline({ args = [], options = {}, logger }) {
  const opened = openFile(args, logger, options, 'read:outline');
  if (opened.failure) return opened.failure;
  const { file, doc } = opened;
  const entries = tools.outlineOf(doc.text, doc.kind);
  const lineCount = tools.splitLines(doc.text).length;
  const large = doc.text.length > tools.RANGE_LIMIT;
  if (!options.json) {
    logger.log(`${shown(file)} — ${doc.text.length.toLocaleString('en-US')} chars, ${lineCount} lines${large ? ` (large: read a part — at most ${tools.RANGE_LIMIT.toLocaleString('en-US')} chars per read)` : ''}`);
    for (const line of tools.formatOutline(entries, doc.kind, { limit: 60, file: shown(file) })) logger.log(line);
  }
  return { ok: true, file: shown(file), kind: doc.kind, chars: doc.text.length, lines: lineCount, large, entries };
}

function sectionRequest(options) {
  const fromCol = options['from-col'] !== undefined ? Number(options['from-col']) : 1;
  return {
    lines: options.lines !== undefined && options.lines !== true ? String(options.lines) : '',
    heading: typeof options.heading === 'string' ? options.heading : '',
    id: options.id !== undefined && options.id !== true ? String(options.id) : '',
    fromCol,
    raw: Boolean(options.raw)
  };
}

/** The file and the part `by` names: `{ file, doc, section }`, or `{ failure }`. */
function readSection(args, options, logger, by) {
  const opened = openFile(args, logger, options, 'read:section', { streamsRange: Boolean(by.lines) });
  if (opened.error === 'too_large' && by.lines) {
    // Past the document limit a line range is still readable: the file is streamed.
    const { sectionOfLargeFile } = require('../lib/read-stream');
    return { file: opened.file, doc: { kind: tools.kindOf(opened.file), text: null }, section: sectionOfLargeFile(opened.file, by) };
  }
  if (opened.failure) return { failure: opened.failure };
  return { file: opened.file, doc: opened.doc, section: sectionOf(opened.doc.text, opened.doc.kind, by) };
}

function sectionFailure(logger, options, file, doc, section) {
  const outline = section.outline ? tools.formatOutline(section.outline, doc.kind, { limit: 30, file: shown(file) }) : undefined;
  if (!options.json && outline) {
    logger.error(`read:section — ${ERRORS[section.error]}; the parts are:`);
    for (const line of outline) logger.error(line);
    return { ok: false, reason: section.error, file: shown(file), exitCode: 1 };
  }
  return fail(logger, options, 'read:section', section.error, { file: shown(file), ...(section.lines != null ? { lines: section.lines } : {}), ...(outline ? { outline } : {}) });
}

function logSection(logger, rel, section, by) {
  const quoted = tools.quotePath(rel);
  const label = section.heading || (section.headings ? [...new Set(section.headings.filter(Boolean))].join(' · ') : '');
  logger.log(`# ${rel} — lines ${section.ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ')}${label ? ` · ${label}` : ''}`);
  logger.log(section.text);
  if (section.truncated) logger.log(`… continues: aioson read:section ${quoted} --lines=${section.next}${section.next_col ? ` --from-col=${section.next_col}` : ''}${by.raw ? ' --raw' : ''}`);
  if (section.abbreviated > 0) logger.log(`(${section.abbreviated} data: URI(s) shortened — --raw prints them whole)`);
  if (section.also && section.also.length > 0) logger.log(`(also: ${section.also.map((item) => `${item.heading} ${item.lines}`).join('; ')})`);
}

async function runReadSection({ args = [], options = {}, logger }) {
  const by = sectionRequest(options);
  if (!Number.isInteger(by.fromCol) || by.fromCol < 1) return fail(logger, options, 'read:section', 'bad_from_col');
  const read = readSection(args, options, logger, by);
  if (read.failure) return read.failure;
  const { file, doc, section } = read;
  if (section.error) return sectionFailure(logger, options, file, doc, section);
  const rel = shown(file);
  if (!options.json) logSection(logger, rel, section, by);
  return {
    ok: true,
    file: rel,
    kind: doc.kind,
    chars: section.chars,
    ranges: section.ranges,
    heading: section.heading,
    headings: section.headings,
    hits: section.hits,
    also: section.also,
    text: section.text,
    truncated: section.truncated,
    next: section.next,
    next_col: section.next_col,
    abbreviated: section.abbreviated
  };
}

function limitOf(options) {
  const n = Number(options.limit);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 20) : 5;
}

/** Every part of `files` that holds the query, file by file: `{ matches, terms }`, or `{ error: 'no_terms' }`. */
function searchFiles(files, query, limit) {
  const matches = [];
  let terms = [];
  for (const file of files) {
    const doc = tools.readDocument(file);
    if (doc.error) continue;
    const found = tools.findIn(doc.text, doc.kind, query, { limit });
    terms = found.terms;
    if (found.error === 'no_terms') return { error: 'no_terms' };
    for (const match of found.matches) matches.push({ file: shown(file), ...match });
  }
  return { matches, terms };
}

function logFind(logger, query, walked, matches, top) {
  const capped = walked.over > 0 ? ` (the first ${tools.MAX_FOLDER_FILES} files only, ${walked.over} more not searched — name a narrower folder)` : '';
  logger.log(`read:find "${query}" — ${matches.length} part(s) in ${walked.files.length} file(s)${capped}${matches.length > top.length ? `, the best ${top.length}` : ''}`);
  if (walked.archived > 0) logger.log(`${walked.archived} file(s) in archive folders (${[...ARCHIVE_DIRS].map((name) => `${name}/`).join(', ')}) not searched — --all searches them`);
  for (const match of top) {
    logger.log(`${match.file}:${match.start}-${match.end} · ${tools.kchars(match.chars)} · ${match.title} [${match.matched.join(', ')}]`);
    for (const hit of match.hits) logger.log(`  ${hit.line}: ${hit.text}`);
  }
  if (top.length > 0) logger.log('Read a part: Read with offset/limit on its lines, or aioson read:section <file> --lines=A-B');
}

async function runReadFind({ args = [], options = {}, logger }) {
  const query = typeof options.query === 'string' ? options.query : (typeof options.q === 'string' ? options.q : '');
  if (!query.trim()) return fail(logger, options, 'read:find', 'missing_query');
  const raw = args[0];
  if (!raw) return fail(logger, options, 'read:find', 'missing_file');
  const target = path.resolve(process.cwd(), String(raw));
  let stat;
  try { stat = fs.statSync(target); } catch { return fail(logger, options, 'read:find', 'not_found', { file: shown(target) }); }
  const limit = limitOf(options);
  const walked = stat.isDirectory() ? tools.folderFiles(target, { all: Boolean(options.all) }) : { files: [target], archived: 0, over: 0 };
  const { files } = walked;
  const searched = searchFiles(files, query, limit);
  if (searched.error) return fail(logger, options, 'read:find', searched.error);
  const { matches, terms } = searched;
  matches.sort((a, b) => b.matched.length - a.matched.length || b.score - a.score || a.chars - b.chars);
  const top = matches.slice(0, limit);
  if (!options.json) logFind(logger, query, walked, matches, top);
  const plain = top.map((match) => {
    const copy = { ...match };
    delete copy.score;
    return copy;
  });
  return { ok: true, query, terms, files: files.length, capped: walked.over > 0, over: walked.over, archived: walked.archived, total: matches.length, matches: plain };
}

module.exports = { runReadOutline, runReadSection, runReadFind };
