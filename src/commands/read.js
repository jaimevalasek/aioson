'use strict';

/**
 * Read only the part of a large file the task needs (lib/read-tools.js):
 *
 *   aioson read:outline <file> [--json]
 *   aioson read:section <file> --heading="<text>" | --id=<ID> | --lines=A-B [--json]
 *   aioson read:find <file|folder> --query="<words>" [--limit=5] [--json]
 *
 * The read guard (bin/aioson-read-guard.js) refuses a whole read of a large
 * `.aioson/` data file and points here; any host can call these directly.
 * Line numbers are 1-based and inclusive — the numbers Read's offset/limit takes.
 */

const fs = require('node:fs');
const path = require('node:path');
const tools = require('../lib/read-tools');

const ERRORS = {
  missing_file: 'name the file: aioson read:<outline|section|find> <file>',
  not_found: 'not found',
  not_a_file: 'not a file',
  too_large: 'larger than 20 MB',
  binary: 'a binary file, not a document',
  bad_lines: '--lines takes A-B (e.g. --lines=120-188)',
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
  if (!options.json) logger.error(`${command} — ${ERRORS[reason] || reason}`);
  return { ok: false, reason, ...extra, exitCode: 1 };
}

function openFile(args, logger, options, command) {
  const raw = args[0];
  if (!raw) return { failure: fail(logger, options, command, 'missing_file') };
  const file = path.resolve(process.cwd(), String(raw));
  const doc = tools.readDocument(file);
  if (doc.error) return { failure: fail(logger, options, command, doc.error, { file: shown(file) }) };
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
    for (const line of tools.formatOutline(entries, doc.kind, { limit: 60 })) logger.log(line);
  }
  return { ok: true, file: shown(file), kind: doc.kind, chars: doc.text.length, lines: lineCount, large, entries };
}

async function runReadSection({ args = [], options = {}, logger }) {
  const opened = openFile(args, logger, options, 'read:section');
  if (opened.failure) return opened.failure;
  const { file, doc } = opened;
  const by = {
    lines: options.lines !== undefined && options.lines !== true ? String(options.lines) : '',
    heading: typeof options.heading === 'string' ? options.heading : '',
    id: options.id !== undefined && options.id !== true ? String(options.id) : ''
  };
  const section = tools.sectionOf(doc.text, doc.kind, by);
  if (section.error) {
    const outline = section.outline ? tools.formatOutline(section.outline, doc.kind, { limit: 30 }) : undefined;
    if (!options.json && outline) {
      logger.error(`read:section — ${ERRORS[section.error]}; the parts are:`);
      for (const line of outline) logger.error(line);
      return { ok: false, reason: section.error, file: shown(file), exitCode: 1 };
    }
    return fail(logger, options, 'read:section', section.error, { file: shown(file), ...(outline ? { outline } : {}) });
  }
  const rel = shown(file);
  const quoted = /\s/.test(rel) ? `"${rel}"` : rel;
  if (!options.json) {
    const label = section.heading || (section.headings ? [...new Set(section.headings.filter(Boolean))].join(' · ') : '');
    logger.log(`# ${rel} — lines ${section.ranges.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ')}${label ? ` · ${label}` : ''}`);
    logger.log(section.text);
    if (section.truncated) logger.log(`… continues: aioson read:section ${quoted} --lines=${section.next}`);
    if (section.also && section.also.length > 0) logger.log(`(also: ${section.also.map((item) => `${item.heading} ${item.lines}`).join('; ')})`);
  }
  return {
    ok: true,
    file: rel,
    kind: doc.kind,
    chars: doc.text.length,
    ranges: section.ranges,
    heading: section.heading,
    headings: section.headings,
    hits: section.hits,
    also: section.also,
    text: section.text,
    truncated: section.truncated,
    next: section.next
  };
}

function limitOf(options) {
  const n = Number(options.limit);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 20) : 5;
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
  const files = stat.isDirectory() ? tools.folderFiles(target) : [target];
  const matches = [];
  let terms = [];
  for (const file of files) {
    const doc = tools.readDocument(file);
    if (doc.error) continue;
    const found = tools.findIn(doc.text, doc.kind, query, { limit });
    terms = found.terms;
    if (found.error === 'no_terms') return fail(logger, options, 'read:find', 'no_terms');
    for (const match of found.matches) matches.push({ file: shown(file), ...match });
  }
  matches.sort((a, b) => b.matched.length - a.matched.length || b.score - a.score || a.chars - b.chars);
  const top = matches.slice(0, limit);
  if (!options.json) {
    const capped = files.length >= tools.MAX_FOLDER_FILES ? ` (the first ${tools.MAX_FOLDER_FILES} files only — name a narrower folder)` : '';
    logger.log(`read:find "${query}" — ${matches.length} part(s) in ${files.length} file(s)${capped}${matches.length > top.length ? `, the best ${top.length}` : ''}`);
    for (const match of top) {
      logger.log(`${match.file}:${match.start}-${match.end} · ${tools.kchars(match.chars)} · ${match.title} [${match.matched.join(', ')}]`);
      for (const hit of match.hits) logger.log(`  ${hit.line}: ${hit.text}`);
    }
    if (top.length > 0) logger.log('Read a part: Read with offset/limit on its lines, or aioson read:section <file> --lines=A-B');
  }
  const plain = top.map((match) => {
    const copy = { ...match };
    delete copy.score;
    return copy;
  });
  return { ok: true, query, terms, files: files.length, capped: files.length >= tools.MAX_FOLDER_FILES, total: matches.length, matches: plain };
}

module.exports = { runReadOutline, runReadSection, runReadFind };
