'use strict';

/**
 * operator-memory — decision CRUD with atomic promote (Phase 2, v1.13.0).
 *
 * Atomicity boundary (AC-P2-03): SQLite transaction wraps fs operations.
 * Crash mid-transaction → rollback. Markdown is source-of-truth (PMD-AN-06);
 * FTS5 mirror is regenerable. See architecture-operator-memory.md § Phase 2.
 *
 * Schema (frontmatter + body):
 *   ---
 *   slug: ...
 *   signal_type: ...
 *   promoted_at: <ISO>
 *   last_reinforced: <ISO>
 *   reinforcement_count: 0
 *   superseded_by: null
 *   category: identity | autonomy | tooling | default
 *   source_agent: ...
 *   quotes: [...]                       # capped at 5
 *   version_schema: "1.0"
 *   deprecated_by: null
 *   ---
 *
 *   # {Title}
 *
 *   {Body — short paragraph}
 *
 *   ## Trigger quotes
 *   - "..."
 */

const fs = require('node:fs');
const path = require('node:path');
const { getStorageRoot, openIndexDb } = require('./storage');
const { deleteProposal, proposalPath } = require('./proposal');
const { isValidDecisionSlug } = require('./slug');
const {
  decideScope,
  foldText,
  namesCrossProjectScope,
  parseList,
  projectSets,
  recordProject,
  serializeProjectSets,
  SCOPE_OPERATOR,
  SCOPE_PROJECT,
  VALID_SCOPES
} = require('./project-scope');
const { escapeYamlString, quotesToYaml, projectLines, readScalar } = require('./frontmatter');
const { writeAtomicallySync } = require('../lib/feature-registry-storage');

const SCHEMA_VERSION = '1.0';
const MAX_BODY_CHARS = 500;
const VALID_CATEGORIES = ['identity', 'autonomy', 'tooling', 'default'];

function assertValidDecisionSlug(slug) {
  if (!isValidDecisionSlug(slug)) {
    throw new Error(`invalid decision slug: ${JSON.stringify(String(slug)).slice(0, 120)}`);
  }
}

const CATEGORY_KEYWORDS = {
  identity: ['preferencia', 'preference', 'estilo', 'style', 'communication', 'comunicacao', 'linguagem', 'language', 'tom', 'tone'],
  autonomy: ['commit', 'push', 'publish', 'deploy', 'merge', 'release', 'tag'],
  tooling: ['cli', 'tool', 'comando', 'command', 'aws', 'gcp', 'kubectl', 'docker', 'npm', 'pip']
};

// Whole words of folded text, never substrings: "automático" holds no `tom`
// (tone) and "client" no `cli`, while "preferência" is `preferencia`. The
// boundaries are Unicode letters and digits — `\b` breaks beside a non-ASCII
// letter. A plural (`commits`, `pushes`, `preferencias`) still counts.
function hasWord(text, word) {
  return new RegExp(`(?<![\\p{L}\\p{N}])${word}(?:e?s)?(?![\\p{L}\\p{N}])`, 'u').test(text);
}

function inferCategory(signalType, body) {
  if (signalType !== 'authorization') return 'default';
  const text = foldText(body);
  for (const cat of ['identity', 'autonomy', 'tooling']) {
    if (CATEGORY_KEYWORDS[cat].some((kw) => hasWord(text, kw))) return cat;
  }
  return 'default';
}

function decisionPath(identity, slug) {
  assertValidDecisionSlug(slug);
  return path.join(getStorageRoot(identity), 'decisions', `${slug}.md`);
}

function historyPath(identity, slug, isoStamp) {
  assertValidDecisionSlug(slug);
  return path.join(getStorageRoot(identity), 'history', `${isoStamp.replace(/[:.]/g, '-')}-${slug}.md`);
}

function deriveTitle(proposal) {
  const text = String(proposal || '').trim();
  if (!text) return 'Untitled decision';
  return text.charAt(0).toUpperCase() + text.slice(1, 100);
}

function scopeLines(record) {
  return [`scope: ${record.scope}`, ...projectLines(record)];
}

// MEMORY.md is regenerable from decisions/ (markdown is the source of truth),
// so a failed regeneration never fails the write that preceded it.
function regenerateIndexQuietly(identity) {
  try {
    const { regenerateIndex } = require('./index-md');
    regenerateIndex(identity);
  } catch { /* index regen failure is non-fatal */ }
}

/** Atomic in-place rewrite of one decision file (unique temp + rename), then the index. */
function rewriteDecision(identity, filePath, content) {
  writeAtomicallySync(filePath, content);
  regenerateIndexQuietly(identity);
}

function serializeDecision(data) {
  const body = String(data.body || data.proposal || '').slice(0, MAX_BODY_CHARS);
  const title = deriveTitle(data.title || data.proposal);
  const lines = [
    '---',
    `slug: ${data.slug}`,
    `signal_type: ${data.signal_type}`,
    `promoted_at: ${data.promoted_at}`,
    `last_reinforced: ${data.last_reinforced}`,
    `reinforcement_count: ${data.reinforcement_count}`,
    `superseded_by: ${data.superseded_by ?? 'null'}`,
    `category: ${data.category}`,
    `source_agent: ${escapeYamlString(data.source_agent)}`,
    `quotes:${quotesToYaml(data.quotes)}`,
    `version_schema: "${SCHEMA_VERSION}"`,
    `deprecated_by: ${data.deprecated_by ?? 'null'}`
  ];
  if (data.feature_slug) lines.push(`feature_slug: ${escapeYamlString(data.feature_slug)}`);
  if (data.session_id) lines.push(`session_id: ${escapeYamlString(data.session_id)}`);
  if (data.scope) lines.push(...scopeLines(data));
  lines.push('---');
  return [
    ...lines,
    '',
    `# ${title}`,
    '',
    body,
    '',
    '## Trigger quotes',
    ...(data.quotes || []).map((q) => `- "${q}"`),
    ''
  ].join('\n');
}

function parseDecisionFile(content) {
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (!fmMatch) return null;
  const body = content.slice(fmMatch[0].length).trim();
  const out = { body };
  let inQuotes = false;
  let quotes = [];
  for (const rawLine of fmMatch[1].split('\n')) {
    if (rawLine.startsWith('quotes:')) {
      const after = rawLine.slice('quotes:'.length).trim();
      if (after === '[]') { inQuotes = false; out.quotes = []; continue; }
      if (after === '') { inQuotes = true; quotes = []; continue; }
      inQuotes = true; quotes = []; continue;
    }
    if (inQuotes) {
      const m = rawLine.match(/^\s+-\s+'?([\s\S]*?)'?\s*$/);
      if (m) {
        quotes.push(m[1].replace(/''/g, "'"));
        continue;
      } else {
        inQuotes = false;
        out.quotes = quotes;
      }
    }
    const fieldMatch = rawLine.match(/^([a-z_]+):\s*(.*)$/);
    if (fieldMatch) {
      const [, key, rawValue] = fieldMatch;
      let value = rawValue.trim();
      if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replace(/''/g, "'");
      if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
      out[key] = readScalar(rawValue, value);
    }
  }
  if (inQuotes) out.quotes = quotes;
  if (!out.quotes) out.quotes = [];
  return out;
}

/** The proposal a decision states: its paragraph, the heading when it has none. */
function decisionStatement(decision) {
  const body = String((decision && decision.body) || '');
  const quotesAt = body.indexOf('\n## Trigger quotes');
  const own = quotesAt === -1 ? body : body.slice(0, quotesAt);
  const heading = (own.match(/^#\s+(.*)$/m) || [])[1] || '';
  return own.replace(/^#\s+.*$/m, '').trim() || heading.trim();
}

function readDecision(identity, slug) {
  const filePath = decisionPath(identity, slug);
  if (!fs.existsSync(filePath)) return null;
  return parseDecisionFile(fs.readFileSync(filePath, 'utf8'));
}

/**
 * Atomically promote a proposal to a decision.
 *
 * SQLite transaction wraps:
 *   1. INSERT INTO decisions_fts
 *   2. write decisions/{slug}.md (atomic via a unique temp + rename; the
 *      temp is removed when the write fails)
 *   3. delete proposals/{slug}.md
 *
 * Returns the decision data on success. Throws on transaction failure.
 */
function promoteProposal({ identity, proposal: proposalData, scope: requestedScope = null }) {
  const decision = decisionFromProposal(proposalData, requestedScope);
  const decFilePath = decisionPath(identity, decision.slug);
  const propPath = proposalPath(identity, decision.slug);

  const db = openIndexDb();
  try {
    const txn = db.transaction(() => {
      db.prepare(`
        INSERT INTO decisions_fts (identity, slug, signal_type, category, body, last_reinforced)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(identity, decision.slug, decision.signal_type, decision.category, decision.body, decision.last_reinforced);

      writeAtomicallySync(decFilePath, serializeDecision(decision));

      if (fs.existsSync(propPath)) {
        fs.unlinkSync(propPath);
      }
    });
    // IMMEDIATE takes the write lock first, so busy_timeout waits out another
    // session writing the shared database. A deferred transaction reads (the
    // FTS insert does) and then upgrades, and SQLite fails that upgrade at
    // once with SQLITE_BUSY: a capture in a parallel lane lost its promotion.
    txn.immediate();
  } finally {
    db.close();
  }

  // Post-commit: regenerate MEMORY.md index (outside the transaction).
  regenerateIndexQuietly(identity);

  return decision;
}

/** The decision a proposal becomes when it is promoted now. */
function decisionFromProposal(proposalData, requestedScope) {
  const now = new Date().toISOString();
  const body = String(proposalData.proposal || '').slice(0, MAX_BODY_CHARS);
  const category = inferCategory(proposalData.signal_type, body);
  const sets = projectSets(proposalData);
  const projects = [...new Set(sets.flat())];
  // Only the user's words name a scope: the paraphrase is the agent's.
  const scope = decideScope({
    projectKeys: sets.map((set) => set[0]),
    explicit: namesCrossProjectScope(proposalData.quotes || []),
    requested: requestedScope
  });
  return {
    slug: proposalData.slug,
    signal_type: proposalData.signal_type,
    promoted_at: now,
    last_reinforced: now,
    reinforcement_count: 0,
    superseded_by: null,
    category,
    source_agent: proposalData.source_agent || 'unknown',
    quotes: proposalData.quotes || [],
    body,
    title: proposalData.proposal,
    deprecated_by: null,
    feature_slug: proposalData.feature_slug || null,
    session_id: proposalData.session_id || null,
    // Always written, operator-wide when no project was recorded: a decision
    // with no scope field is then one saved before scopes existed, which
    // archive.js tells apart (a pre-scope decision must prove it is standing).
    scope,
    projects,
    project_sets: sets,
    project_names: parseList(proposalData.project_names)
  };
}

const MAX_DECISION_QUOTES = 5;

/**
 * The quotes a decision keeps, at most MAX_DECISION_QUOTES: the first (what
 * promoted it), any that names every project (the proof a habit is read from,
 * operator-portfolio.js), then the newest.
 */
function keepQuotes(quotes) {
  const unique = [...new Set(quotes.map((q) => String(q || '').replace(/\s+/g, ' ').trim()).filter(Boolean))];
  if (unique.length <= MAX_DECISION_QUOTES) return unique;
  const [first, ...rest] = unique;
  const keep = new Set([first, ...rest.filter((q) => namesCrossProjectScope([q])).slice(-(MAX_DECISION_QUOTES - 1))]);
  for (let i = rest.length - 1; i >= 0 && keep.size < MAX_DECISION_QUOTES; i -= 1) keep.add(rest[i]);
  return unique.filter((q) => keep.has(q));
}

/** `content` with its frontmatter quotes and its "## Trigger quotes" list set to `quotes`. */
function setQuotes(content, quotes) {
  const close = content.indexOf('\n---', 3);
  if (!content.startsWith('---\n') || close === -1) return content;
  const block = /^quotes:.*(?:\n[ \t]+-[ \t].*)*/m;
  const yaml = `quotes:${quotesToYaml(quotes)}`;
  let head = content.slice(0, close);
  head = block.test(head) ? head.replace(block, () => yaml) : `${head}\n${yaml}`;
  let tail = content.slice(close);
  const list = ['## Trigger quotes', ...quotes.map((q) => `- "${q}"`), ''].join('\n');
  const at = tail.indexOf('\n## Trigger quotes');
  tail = at === -1 ? `${tail.replace(/\n*$/, '\n')}\n${list}` : `${tail.slice(0, at + 1)}${list}`;
  return head + tail;
}

/**
 * Reinforce an existing decision in place: bump reinforcement_count and refresh
 * last_reinforced (PMD-11). Used when a signal already promoted is re-detected —
 * strengthens the memory instead of re-promoting (which would duplicate the FTS
 * row and reset promoted_at). `quote` is the user's words this time: kept with
 * the others, or "em todos os meus projetos" said on a repeat widened the
 * decision and was then lost — the habit read from it never appeared.
 *
 * Surgical frontmatter edit — preserves title and body byte-for-byte (unlike a
 * full re-serialize, which cannot recover the title from the merged body).
 * Returns { slug, last_reinforced, previous, reinforcement_count } or null if absent.
 */
function reinforceDecision(identity, slug, { quote = null } = {}) {
  const filePath = decisionPath(identity, slug);
  if (!fs.existsSync(filePath)) return null;

  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = parseDecisionFile(content);
  const previous = (parsed && parsed.last_reinforced) || null;
  const nextCount = Number((parsed && parsed.reinforcement_count) || 0) + 1;
  const now = new Date().toISOString();

  // Replace only the first (frontmatter) occurrence of each field; `.` never
  // spans newlines, so the body is untouched.
  let updated = content
    .replace(/^(reinforcement_count:[ \t]*).*$/m, `$1${nextCount}`)
    .replace(/^(last_reinforced:[ \t]*).*$/m, `$1${now}`);
  const said = String(quote || '').replace(/\s+/g, ' ').trim();
  const known = (parsed && parsed.quotes) || [];
  if (said && !known.includes(said)) updated = setQuotes(updated, keepQuotes([...known, said]));

  // The index surfaces the reinforced date; FTS body/category are unchanged,
  // so no FTS write is needed.
  rewriteDecision(identity, filePath, updated);

  return { slug, last_reinforced: now, previous, reinforcement_count: nextCount };
}

/**
 * Re-detection of a promoted decision in `project`: a project-scoped decision
 * records the checkout's identities and widens to operator-wide once it has
 * been seen in `WIDEN_AT_PROJECTS` distinct projects (disjoint identity sets)
 * or the user's quote names a cross-project scope. `requested` ('operator' |
 * 'project') is the user's explicit choice and wins. A decision with no scope
 * field predates scoping and stays operator-wide unless the user narrows it.
 * Surgical frontmatter edit, body untouched.
 * Returns { scope, previous, projects, changed } or null when the decision is absent.
 */
function applyProjectScope(identity, slug, { project = null, quote = null, requested = null } = {}) {
  const filePath = decisionPath(identity, slug);
  if (!fs.existsSync(filePath)) return null;
  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = parseDecisionFile(content) || {};
  const previous = parsed.scope || SCOPE_OPERATOR;
  if (!parsed.scope && !VALID_SCOPES.includes(requested)) {
    return { scope: previous, previous, projects: [], changed: false };
  }

  const seen = recordProject(parsed, project);
  const nextScope = VALID_SCOPES.includes(requested)
    ? requested
    : (previous === SCOPE_OPERATOR
      ? SCOPE_OPERATOR
      : decideScope({ projectKeys: seen.sets.map((set) => set[0]), explicit: namesCrossProjectScope(quote, parsed.quotes || []) }));
  // A project scope with no known project would hide the decision everywhere.
  if (nextScope === SCOPE_PROJECT && seen.keys.length === 0) {
    return { scope: previous, previous, projects: [], changed: false };
  }
  const changed = nextScope !== parsed.scope
    || serializeProjectSets(seen.sets) !== serializeProjectSets(projectSets(parsed));
  if (!changed) return { scope: nextScope, previous, projects: seen.keys, changed: false };

  rewriteDecision(identity, filePath, setFrontmatterFields(content, scopeLines({ scope: nextScope, project_sets: seen.sets, project_names: seen.names })));
  return { scope: nextScope, previous, projects: seen.keys, changed: true };
}

/** Replace `key: value` lines inside the frontmatter, inserting missing ones before its close. */
function setFrontmatterFields(content, lines) {
  const close = content.indexOf('\n---', 3);
  if (!content.startsWith('---\n') || close === -1) return content;
  let head = content.slice(0, close);
  const tail = content.slice(close);
  for (const line of lines) {
    const key = line.slice(0, line.indexOf(':'));
    const re = new RegExp(`^${key}:.*$`, 'm');
    head = re.test(head) ? head.replace(re, () => line) : `${head}\n${line}`;
  }
  return head + tail;
}

/**
 * Soft-delete a decision or proposal to history/.
 * Returns { mode: 'decision'|'proposal'|'noop', archivedPath: string|null }.
 */
function forgetEntry(identity, slug) {
  const decFilePath = decisionPath(identity, slug);
  const propFilePath = proposalPath(identity, slug);
  const now = new Date().toISOString();

  if (fs.existsSync(decFilePath)) {
    const archived = historyPath(identity, slug, now);
    const content = fs.readFileSync(decFilePath, 'utf8');
    fs.writeFileSync(archived, content, 'utf8');

    const db = openIndexDb();
    try {
      // IMMEDIATE for the same reason as promoteProposal: the FTS delete reads first.
      db.transaction(() => {
        db.prepare('DELETE FROM decisions_fts WHERE identity = ? AND slug = ?').run(identity, slug);
        fs.unlinkSync(decFilePath);
      }).immediate();
    } finally {
      db.close();
    }
    // Post-commit: regenerate MEMORY.md index after decision removed
    regenerateIndexQuietly(identity);
    return { mode: 'decision', archivedPath: archived };
  }
  if (fs.existsSync(propFilePath)) {
    const archived = historyPath(identity, slug, now);
    fs.copyFileSync(propFilePath, archived);
    deleteProposal(identity, slug);
    return { mode: 'proposal', archivedPath: archived };
  }
  return { mode: 'noop', archivedPath: null };
}

module.exports = {
  promoteProposal,
  reinforceDecision,
  applyProjectScope,
  forgetEntry,
  readDecision,
  decisionStatement,
  decisionPath,
  historyPath,
  serializeDecision,
  parseDecisionFile,
  inferCategory,
  CATEGORY_KEYWORDS,
  MAX_BODY_CHARS,
  SCHEMA_VERSION,
  VALID_CATEGORIES
};
