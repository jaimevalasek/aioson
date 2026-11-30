'use strict';

// Frontmatter and `## section` reading shared by the report lints (briefing,
// test report, shakedown): one reader, so the three agree on what a section is.

/** Flat `key: value` frontmatter; `unquote` strips one pair of surrounding quotes. */
function parseFrontmatter(text, { unquote = false } = {}) {
  const match = String(text || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const out = {};
  if (!match) return out;
  for (const line of match[1].split(/\r?\n/)) {
    const kv = line.match(/^([\w-]+):\s*(.*)$/);
    if (kv) out[kv[1]] = unquote ? kv[2].trim().replace(/^["']|["']$/g, '') : kv[2].trim();
  }
  return out;
}

// A string title is the exact heading; a RegExp is tested against the heading
// text as written, trailing spaces included.
function headingMatcher(title) {
  if (title instanceof RegExp) {
    return (line) => {
      const heading = line.match(/^##\s+(.+)$/);
      return Boolean(heading) && title.test(heading[1]);
    };
  }
  return (line) => {
    const heading = line.match(/^##\s+(.+?)\s*$/);
    return Boolean(heading) && heading[1] === title;
  };
}

/** Body of the first `## <heading>` section matching `title` (string or RegExp), or null. */
function sectionBody(text, title) {
  const lines = String(text || '').split(/\r?\n/);
  const matches = headingMatcher(title);
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (start === -1 && matches(lines[i])) {
      start = i + 1;
      continue;
    }
    if (start !== -1 && /^##\s+/.test(lines[i])) {
      return lines.slice(start, i).join('\n');
    }
  }
  return start === -1 ? null : lines.slice(start).join('\n');
}

/** First markdown table in `body` as { header: string[], rows: string[][] }, or null. */
function parseFirstTable(body) {
  const lines = String(body || '').split(/\r?\n/).filter((line) => /^\s*\|/.test(line));
  if (lines.length < 2) return null;
  const cells = (line) => line.split('|').slice(1, -1).map((cell) => cell.trim());
  const header = cells(lines[0]);
  const rows = lines
    .slice(1)
    .filter((line) => !/^\s*\|[\s:|-]+\|?\s*$/.test(line))
    .map(cells);
  return { header, rows };
}

/**
 * One issue per missing mandatory section. Out-of-order sections are provable
 * but tolerable — the contract cares that each section exists and is findable —
 * so when all are present but out of order, one warning. Returns the present
 * and missing titles.
 */
function checkSections(text, sections, issues, warnings) {
  const present = [];
  const missing = [];
  for (const title of sections) {
    if (sectionBody(text, title) === null) missing.push(title);
    else present.push(title);
  }
  for (const title of missing) issues.push(`mandatory section missing: ## ${title}`);
  if (missing.length === 0) {
    const order = [];
    for (const line of text.split(/\r?\n/)) {
      const heading = line.match(/^##\s+(.+?)\s*$/);
      if (heading && sections.includes(heading[1])) order.push(heading[1]);
    }
    if (order.join('|') !== sections.join('|')) {
      warnings.push('mandatory sections are present but not in the canonical order');
    }
  }
  return { present, missing };
}

module.exports = { parseFrontmatter, sectionBody, parseFirstTable, checkSections };
