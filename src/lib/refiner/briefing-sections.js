'use strict';

const crypto = require('node:crypto');

const MANDATORY_SECTIONS = [
  'Context',
  'Problem',
  'Proposed solution',
  'Themes',
  'Risks',
  'Identified gaps',
  'Sources',
  'Open questions'
];

function sectionId(title) {
  return String(title || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

// The review page and the findings key sections by id. Headings that normalize alike, or
// a title with no Latin letter, must not share one, or an edit lands on the wrong section.
function uniqueSectionId(title, used) {
  const base = sectionId(title) || 'section';
  let id = base;
  for (let suffix = 2; used.has(id); suffix += 1) id = `${base}-${suffix}`;
  used.add(id);
  return id;
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function headingSpans(content, matches) {
  return matches.map((match, index) => ({
    title: match[1].trim(),
    bodyStart: match.index + match[0].length,
    bodyEnd: index + 1 < matches.length ? matches[index + 1].index : content.length
  }));
}

function parseBriefingSections(markdown, sourcePath = 'briefings.md') {
  const content = String(markdown || '');
  const matches = sectionHeadings(content);
  const usedIds = new Set();
  const sections = headingSpans(content, matches).map(({ title, bodyStart, bodyEnd }) => {
    const originalText = content.slice(bodyStart, bodyEnd).replace(/^\r?\n/, '').replace(/\s+$/, '');
    return {
      id: uniqueSectionId(title, usedIds),
      title,
      source_path: sourcePath,
      original_text: originalText,
      original_hash: hashText(originalText),
      current_text: originalText,
      status: 'unchanged',
      comments_count: 0
    };
  });

  const missing = MANDATORY_SECTIONS.filter((title) => !sections.some((section) => section.title === title));
  return { sections, missing, source_hash: hashText(content) };
}

function assertMandatorySections(sections) {
  const missing = MANDATORY_SECTIONS.filter((title) => !sections.some((section) => section.title === title));
  if (missing.length > 0) {
    const error = new Error(`Missing mandatory briefing sections: ${missing.join(', ')}`);
    error.code = 'missing_sections';
    error.missing = missing;
    throw error;
  }
}

// Reject duplicate headers: an injected `## ` line in a section body would
// otherwise collapse onto the same title in byTitle, silently relocating or
// dropping content during the round-trip. Fail closed before mutating.
function headingMatches(content) {
  const matches = sectionHeadings(content);
  const titles = matches.map((match) => match[1].trim());
  const duplicates = [...new Set(titles.filter((title, index) => titles.indexOf(title) !== index))];
  if (duplicates.length > 0) {
    const error = new Error(`Duplicate briefing sections: ${duplicates.join(', ')}`);
    error.code = 'duplicate_sections';
    throw error;
  }
  return matches;
}

const toLf = (text) => String(text || '').replace(/\r\n/g, '\n');

// The ending most of the file's lines already use, so a rewrite leaves them as they were.
function lineEndingOf(text) {
  const crlf = (text.match(/\r\n/g) || []).length;
  return 2 * crlf > (text.match(/\n/g) || []).length ? '\r\n' : '\n';
}

// CommonMark fences: three or more backticks (with no backtick after them) or tildes, at
// most three spaces in; the block closes at a run of the same character at least as long,
// alone on its line.
const FENCE_OPEN = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
// `\r?` because the reader also walks a CRLF file as it is, split on \n.
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/;

function closesFence(line, marker) {
  const match = FENCE_CLOSE.exec(line);
  return Boolean(match) && match[1][0] === marker[0] && match[1].length >= marker.length;
}

// [start, end) of each fenced block, from its opening line through its closing one. A
// block nobody closed runs to the end of the text, as Markdown reads it.
function fenceSpans(text) {
  const spans = [];
  let open = null;
  let offset = 0;
  for (const line of text.split('\n')) {
    if (!open) {
      const match = FENCE_OPEN.exec(line);
      if (match) open = { start: offset, marker: match[1] };
    } else if (closesFence(line, open.marker)) {
      spans.push([open.start, offset + line.length]);
      open = null;
    }
    offset += line.length + 1;
  }
  if (open) spans.push([open.start, text.length]);
  return spans;
}

// `## ` lines that start a section. One inside a fenced code block is the author's
// example (`## install` in a shell snippet), part of the section that holds the block.
function sectionHeadings(content) {
  const spans = fenceSpans(content);
  return [...content.matchAll(/^##\s+(.+?)\s*$/gm)]
    .filter((match) => !spans.some(([start, end]) => match.index >= start && match.index < end));
}

// A code block a rewrite opens and never closes runs to the end of the file, so the
// headings after it would read as code and their sections vanish on the next round.
function assertHeadingsKept(written, matches) {
  const kept = new Set(headingMatches(written).map((match) => match[1].trim()));
  const hidden = [...new Set(matches.map((match) => match[1].trim()).filter((title) => !kept.has(title)))];
  if (hidden.length > 0) {
    const error = new Error(`Section text opens a code block it never closes, hiding sections: ${hidden.join(', ')}`);
    error.code = 'hidden_sections';
    throw error;
  }
}

// Runs of blank lines fold to one, except inside a fenced code block, where a blank line
// is part of what the author wrote.
function foldBlankRuns(text) {
  const fold = (prose) => prose.replace(/\n{3,}/g, '\n\n');
  let output = '';
  let cursor = 0;
  for (const [start, end] of fenceSpans(text)) {
    output += fold(text.slice(cursor, start)) + text.slice(start, end);
    cursor = end;
  }
  return output + fold(text.slice(cursor));
}

function serializeBriefingSections(originalMarkdown, sections) {
  assertMandatorySections(sections);
  const byTitle = new Map(sections.map((section) => [section.title, section]));
  const original = String(originalMarkdown || '');
  // Built on \n and given the file's own ending at the end: the sections a round rewrites
  // arrive with \n, the ones it leaves alone keep the file's, and the file must not mix them.
  const content = toLf(original);
  const matches = headingMatches(content);
  if (matches.length === 0) {
    throw new Error('Cannot serialize briefing without Markdown sections');
  }

  let output = '';
  let cursor = 0;
  for (const { title, bodyStart, bodyEnd } of headingSpans(content, matches)) {
    output += content.slice(cursor, bodyStart);
    const replacement = byTitle.get(title);
    const nextText = replacement ? toLf(replacement.current_text) : content.slice(bodyStart, bodyEnd).replace(/^\n/, '');
    output += `\n${nextText.trimEnd()}\n\n`;
    cursor = bodyEnd;
  }

  output += content.slice(cursor);
  const written = foldBlankRuns(output).trimEnd() + '\n';
  // New text is held to the same rule, or the next round could not read this file.
  assertHeadingsKept(written, matches);
  return lineEndingOf(original) === '\r\n' ? written.replace(/\n/g, '\r\n') : written;
}

module.exports = {
  MANDATORY_SECTIONS,
  assertMandatorySections,
  hashText,
  parseBriefingSections,
  sectionId,
  serializeBriefingSections
};
