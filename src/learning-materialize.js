'use strict';

/**
 * cross-tool-project-knowledge — M2/M3: materialize project-knowledge learnings
 * (gotcha/resolution) to disk + regenerate INDEX.md.
 *
 * Called from runDistillation on feature:close (Q-CTPK-02), after auto-promote.
 * Best-effort: the caller wraps this so a disk failure never breaks distillation
 * (BR-CTPK-02). Disk-first so any harness (Claude Code / Codex / OpenCode) reads
 * the knowledge via `.aioson/learnings/INDEX.md` without an `aioson memory:search`.
 *
 * Sync fs (matches neural-chain-noise-file.js) — no new dependency.
 */

const fs = require('node:fs');
const path = require('node:path');

const CATEGORY_BY_KIND = { gotcha: 'gotchas', resolution: 'recipes' };
const CATEGORIES = ['gotchas', 'recipes'];
const LEARNINGS_DIR = '.aioson/learnings';
const MAX_INDEX_LINE = 200;
const INDEX_SIZE_ALERT = 100; // EC-CTPK-06 sanity threshold (telemetry only, no trim)

function sanitizeSlug(title) {
  const s = String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return s || 'untitled';
}

function parseFrontmatter(text) {
  const m = String(text || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i === -1) continue;
    out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

// Best-effort: pull a "## Cited files" list out of an evidence body.
function extractCitedFiles(body) {
  const m = String(body || '').match(/(?:^|\n)#{1,4}\s+Cited files\s*\r?\n([\s\S]*?)(?=\r?\n#{1,4}\s|$)/i);
  if (!m) return [];
  const files = [];
  for (const line of m[1].split(/\r?\n/)) {
    const t = line.replace(/^[-*]\s*/, '').trim();
    if (t && /[/.]/.test(t)) files.push(t);
  }
  return files;
}

function firstLine(body) {
  for (const line of String(body || '').split(/\r?\n/)) {
    const t = line.trim();
    if (t && !t.startsWith('#') && t !== '---') return t;
  }
  return '';
}

function stripFrontmatter(text) {
  return String(text || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
}

function unquote(value) {
  const raw = String(value || '').trim();
  if (/^".*"$/.test(raw)) {
    try { return String(JSON.parse(raw)).trim(); } catch { /* fall through */ }
  }
  return raw.replace(/^(["'])(.*)\1$/, '$2').trim();
}

function titleKey(title) {
  return String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

// The learning an INDEX line points at, relative to .aioson/learnings/: the first
// `[title](path.md)` link or `` `path.md` `` code span. null when the line cites none.
function lineTarget(line) {
  const m = String(line).match(/\]\(<?([^)\s>]+\.md)>?\)|`([^`\s]+\.md)`/);
  if (!m) return null;
  return (m[1] || m[2])
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\.aioson\/learnings\//, '');
}

function yamlList(arr) {
  return `[${arr.map((x) => JSON.stringify(String(x))).join(', ')}]`;
}

function buildLearningFile(row, category, cited) {
  const body = (row.evidence || '').trim() || row.title;
  return [
    '---',
    `learning_id: ${row.learning_id}`,
    `type: ${row.kind}`,
    `category: ${category}`,
    `feature_slug: ${row.feature_slug || ''}`,
    `confidence: ${row.confidence || 'medium'}`,
    `created_at: ${row.created_at || ''}`,
    `updated_at: ${row.updated_at || ''}`,
    `cited_files: ${yamlList(cited)}`,
    '---',
    '',
    `# ${row.title}`,
    '',
    body,
    ''
  ].join('\n');
}

function indexLine(row, slug, category, cited) {
  const summary = firstLine(row.evidence) || row.title;
  let line = `- [${row.title}](${category}/${slug}.md) — ${summary}`;
  if (cited.length) line += `. Files: ${cited.join(', ')}`;
  if (line.length > MAX_INDEX_LINE) line = `${line.slice(0, MAX_INDEX_LINE - 1)}…`;
  return line;
}

// Write (or keep, when disk is current) one file per active row; collect its INDEX line.
// A row whose title a hand-written learning already carries (a retro promotion records
// both) gets no second file: the hand file and its line speak for it.
function writeRowFiles(rows, baseDir, handTitles) {
  const out = { written: 0, skipped: 0, deferred: 0, activeRel: new Set(), indexByCategory: { gotchas: [], recipes: [] } };
  const claimed = new Map(); // relPath -> learning_id (in-run collision guard)

  for (const row of rows) {
    const category = CATEGORY_BY_KIND[row.kind];
    if (!category) continue;
    if (handTitles.has(titleKey(row.title))) { out.deferred += 1; continue; }

    const { slug, rel } = claimRowPath(row, category, claimed);
    out.activeRel.add(rel);
    const cited = extractCitedFiles(row.evidence);
    const absPath = path.join(baseDir, rel);

    // Idempotency (BR-CTPK-03): rewrite only if the row is newer than disk.
    if (diskIsCurrent(absPath, row)) {
      out.skipped += 1;
    } else {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, buildLearningFile(row, category, cited), 'utf8');
      out.written += 1;
    }
    out.indexByCategory[category].push(indexLine(row, slug, category, cited));
  }
  return out;
}

// EC-CTPK-05: same sanitized title across features → disambiguate with feature_slug.
function claimRowPath(row, category, claimed) {
  let slug = sanitizeSlug(row.title);
  let rel = `${category}/${slug}.md`;
  if (claimed.has(rel) && claimed.get(rel) !== row.learning_id) {
    slug = `${slug}-${sanitizeSlug(row.feature_slug || 'x')}`;
    rel = `${category}/${slug}.md`;
  }
  claimed.set(rel, row.learning_id);
  return { slug, rel };
}

function diskIsCurrent(absPath, row) {
  if (!fs.existsSync(absPath)) return false;
  const fm = parseFrontmatter(fs.readFileSync(absPath, 'utf8'));
  return Boolean(fm.updated_at && row.updated_at && fm.updated_at >= row.updated_at);
}

function listMarkdown(dir) {
  try { return fs.readdirSync(dir).filter((name) => name.endsWith('.md')).sort(); } catch { return []; }
}

function categoryFiles(baseDir) {
  return CATEGORIES.flatMap((category) => listMarkdown(path.join(baseDir, category)).map((name) => `${category}/${name}`));
}

// EC-CTPK-09: remove DB-managed orphan files (learning archived/removed). Only
// touch files that carry a learning_id frontmatter — never user-authored files.
function removeOrphanFiles(baseDir, activeRel) {
  let removed = 0;
  const removedRel = new Set();
  const orphans = categoryFiles(baseDir).filter((rel) => !activeRel.has(rel) && hasLearningId(path.join(baseDir, rel)));
  for (const rel of orphans) {
    removedRel.add(rel);
    try { fs.unlinkSync(path.join(baseDir, rel)); removed += 1; } catch { /* best-effort */ }
  }
  return { removed, removedRel };
}

// M3 — regenerate INDEX.md (category ASC, updated_at DESC from query order; BR-CTPK-11).
// The DB owns only the lines of the files it writes. Every other line (an agent's
// hand-written learning, a retro promotion, a curated note) is kept verbatim, and a
// hand-written learning file the index no longer cites gets its line back.
function writeIndex(baseDir, hand, { indexByCategory, activeRel, removedRel }) {
  const indexPath = path.join(baseDir, 'INDEX.md');
  const kept = keptIndexLines(readIndex(indexPath), baseDir, activeRel, removedRel);
  const recovered = recoverUnindexedLines(hand, kept.targets);
  const managed = CATEGORIES.flatMap((category) => indexByCategory[category]);

  const lines = ['# Project Learnings', '', ...managed];
  for (const block of [kept.lines, recovered]) {
    if (block.length === 0) continue;
    if (lines.length > 2) lines.push('');
    lines.push(...block);
  }
  if (lines.length === 2) lines.push('_No project learnings yet._');
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(indexPath, `${lines.join('\n')}\n`, 'utf8');
  return { preserved: kept.entries, recovered: recovered.length };
}

/**
 * Materialize active gotcha/resolution learnings to disk + regenerate INDEX.md.
 * @returns {{ok:boolean, written:number, skipped:number, deferred?:number, removed:number, preserved?:number, recovered?:number, total:number, indexOverCap?:boolean, reason?:string}}
 */
function materializeLearnings({ db, targetDir }) {
  if (!db || !targetDir) return { ok: false, reason: 'missing_args' };

  // A very old DB that somehow skipped Phase 4 won't have `kind` — guard.
  const cols = db.prepare('PRAGMA table_info(project_learnings)').all().map((r) => r.name);
  if (!cols.includes('kind')) return { ok: true, written: 0, skipped: 0, removed: 0, total: 0, reason: 'no_kind_column' };

  const rows = db.prepare(`
    SELECT learning_id, feature_slug, title, kind, confidence, evidence, created_at, updated_at
    FROM project_learnings
    WHERE status = 'active' AND kind IN ('gotcha', 'resolution')
    ORDER BY kind ASC, updated_at DESC
  `).all();

  const baseDir = path.join(targetDir, LEARNINGS_DIR);

  // EC-CTPK-02: nothing active and no existing dir → true no-op (don't create junk).
  if (rows.length === 0 && !fs.existsSync(baseDir)) {
    return { ok: true, written: 0, skipped: 0, removed: 0, total: 0 };
  }

  const hand = scanHandLearnings(baseDir);
  const files = writeRowFiles(rows, baseDir, new Set(hand.map((h) => titleKey(h.title))));
  const orphans = removeOrphanFiles(baseDir, files.activeRel);
  const index = writeIndex(baseDir, hand, { ...files, removedRel: orphans.removedRel });

  return {
    ok: true,
    written: files.written,
    skipped: files.skipped,
    deferred: files.deferred,
    removed: orphans.removed,
    preserved: index.preserved,
    recovered: index.recovered,
    total: rows.length,
    indexOverCap: rows.length > INDEX_SIZE_ALERT
  };
}

function readIndex(indexPath) {
  try { return fs.readFileSync(indexPath, 'utf8'); } catch { return ''; }
}

function hasLearningId(absPath) {
  try { return Boolean(parseFrontmatter(fs.readFileSync(absPath, 'utf8')).learning_id); } catch { return false; }
}

// The lines of the current INDEX.md the DB does not own, in their order: the title
// and the empty placeholder are rebuilt, a line citing a DB-written file (active,
// just removed, or carrying learning_id) is regenerated from its row.
function keptIndexLines(content, baseDir, activeRel, removedRel) {
  const owned = (target) => activeRel.has(target) || removedRel.has(target) || hasLearningId(path.join(baseDir, target));
  const lines = [];
  for (const raw of String(content || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (isRebuiltLine(line, owned)) continue;
    // Blank lines survive only as single separators between kept lines.
    if (line !== '' || (lines.length > 0 && lines[lines.length - 1] !== '')) lines.push(line);
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return {
    lines,
    targets: new Set(lines.map((line) => lineTarget(line)).filter(Boolean)),
    entries: lines.filter((line) => /^\s*(?:[-*]|\d+[.)])\s+\S/.test(line)).length
  };
}

function isRebuiltLine(line, owned) {
  if (/^#\s+Project Learnings$/i.test(line) || /^_No project learnings yet\._$/i.test(line.trim())) return true;
  const target = lineTarget(line);
  return Boolean(target && owned(target));
}

// The hand-written learnings (no learning_id) at the root or in a category folder, in
// path order: title from frontmatter, first heading, or file name.
function scanHandLearnings(baseDir) {
  const rootFiles = listMarkdown(baseDir).filter((name) => !/^(INDEX|README)\.md$/i.test(name));
  return [...rootFiles, ...categoryFiles(baseDir)]
    .map((rel) => readHandLearning(baseDir, rel))
    .filter(Boolean);
}

function readHandLearning(baseDir, rel) {
  let text;
  try { text = fs.readFileSync(path.join(baseDir, rel), 'utf8'); } catch { return null; }
  const fm = parseFrontmatter(text);
  if (fm.learning_id) return null;
  const body = stripFrontmatter(text);
  const heading = body.match(/^#\s+(.+?)\s*$/m);
  return {
    rel,
    title: unquote(fm.title) || (heading && heading[1]) || path.basename(rel, '.md'),
    summary: firstLine(body).replace(/^(?:[-*]|\d+[.)])\s+/, ''),
    active: !fm.status || unquote(fm.status).toLowerCase() === 'active'
  };
}

// A hand-written learning no kept line cites: without a line no harness reaches it, so
// it gets one back. `status:` other than active in its frontmatter keeps it out.
function recoverUnindexedLines(hand, citedTargets) {
  const out = [];
  for (const { rel, title, summary, active } of hand) {
    if (!active || citedTargets.has(rel)) continue;
    let line = `- [${title}](${rel})${summary && summary !== title ? ` — ${summary}` : ''}`;
    if (line.length > MAX_INDEX_LINE) line = `${line.slice(0, MAX_INDEX_LINE - 1)}…`;
    out.push(line);
  }
  return out;
}

module.exports = { materializeLearnings, sanitizeSlug, extractCitedFiles, lineTarget, CATEGORY_BY_KIND };
