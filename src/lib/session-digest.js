'use strict';

/**
 * The session-start digest (`aioson context:digest`). The gateway block made
 * every session, before its first answer, read project.context.md in full, run
 * context:validate --json, read the learnings index and run the operator-memory
 * recall: 10-12 KB on a real project, most of it re-read by the activated
 * agent's own kernel. The digest is one compact read carrying what the session
 * acts on — the same validator's verdict, the project's frontmatter essentials
 * and the names of its sections, the memory titles and learnings that match
 * the request plus the top-ranked ones — and the commands that open each full
 * version. Nothing binding is dropped: validation still decides setup, and
 * every cut list says how many it left out and how to read them.
 */

const fs = require('node:fs');
const path = require('node:path');
const { validateProjectContextFile } = require('../context');
const { foldText } = require('../operator-memory/project-scope');
const { STOPWORDS } = require('../operator-memory/loader');
const { inspectTemplateVersion, sessionTemplateWarning } = require('../template-version-status');
const { insidePlay, DATABASES_ENV } = require('./play-bridge');

// The frontmatter fields kernels and routing read; the rest stays in the file.
const ESSENTIAL_FIELDS = [
  'project_name', 'project_type', 'profile', 'framework', 'classification',
  'interaction_language', 'conversation_language', 'design_skill', 'test_runner'
];
const MEMORY_MATCHED = 8;
const MEMORY_TOP = 8;
// Decisions standing in two or more projects: few by nature, all shown.
const HABITS_MAX = 5;
const LEARNINGS_MAX = 6;
// A line of the index without a link is its own title: it is cut here.
const LEARNING_LINE_MAX = 160;
const ISSUES_MAX = 6;
// What the session start may cost, as printed (compact JSON): fitBudget.
const DIGEST_BUDGET_BYTES = 3072;
const LEARNINGS_INDEX = '.aioson/learnings/INDEX.md';

function taskWords(text) {
  return [...new Set(foldText(String(text || '')).split(/[^a-z0-9]+/).filter((word) => word.length >= 3 && !STOPWORDS.has(word)))];
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function bodySections(content) {
  // A `##` inside a code fence is an example, not a section of the file.
  const body = String(content || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').replace(/^(```|~~~)[\s\S]*?^\1.*$/gm, '');
  return [...body.matchAll(/^##\s+(.+?)\s*$/gm)].map((match) => match[1].replace(/\s*\(.*\)$/, '').trim()).filter(Boolean);
}

/** The frontmatter fields routing reads, the empty ones left out. */
function projectEssentials(data) {
  const essentials = {};
  for (const field of ESSENTIAL_FIELDS) {
    const value = data && data[field];
    if (value !== undefined && value !== null && value !== '') essentials[field] = value;
  }
  if (data && data.web3_enabled === true) essentials.web3_enabled = true;
  return essentials;
}

async function validationPart(targetDir) {
  const result = await validateProjectContextFile(targetDir);
  const rel = '.aioson/context/project.context.md';
  if (result.valid) {
    const essentials = projectEssentials(result.data);
    const content = readText(path.join(targetDir, rel)) || '';
    return {
      valid: true,
      project: {
        ...essentials,
        sections: bodySections(content),
        full: `${rel} (${Buffer.byteLength(content)} B): read it when the task touches a listed section; an activated agent's kernel reads it itself`
      }
    };
  }
  const reason = !result.exists ? 'missing_file' : !result.parsed ? 'invalid_frontmatter' : 'invalid_fields';
  return {
    valid: false,
    reason,
    issues: (result.issues || []).slice(0, ISSUES_MAX).map((issue) => issue.id || issue.key),
    next: `read ${rel}; if still invalid after an objectively inferable repair, run /setup (.aioson/agents/setup.md) — details: aioson context:validate . --json`
  };
}

// The rules the context selector loads: every Markdown file under the folder,
// its subfolders included, README and dot entries aside.
function rulesCount(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  let count = 0;
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) count += rulesCount(path.join(dir, entry.name));
    else if (entry.isFile() && entry.name.endsWith('.md') && entry.name.toLowerCase() !== 'readme.md') count += 1;
  }
  return count;
}

// The digest names a lesson; its file tells it. A line that opens with a link
// keeps the link alone — the index's own description after it cost 4.6 KB for
// five lines on a real project, more than the rest of the digest together.
function learningTitle(line) {
  const link = /^[-*\d.)\s]*(\[[^\]]+\]\([^)]+\))/.exec(line);
  if (link) return `- ${link[1]}`;
  return line.length > LEARNING_LINE_MAX ? `${line.slice(0, LEARNING_LINE_MAX).replace(/\s+\S*$/, '')}…` : line;
}

function learningsPart(targetDir, words) {
  const rel = LEARNINGS_INDEX;
  const content = readText(path.join(targetDir, rel));
  if (content === null) return null;
  const lines = content.split(/\r?\n/).filter((line) => /^\s*(?:[-*]|\d+[.)])\s+\S/.test(line)).map((line) => line.trim());
  if (lines.length === 0) return { total: 0 };
  // The lines sharing the most task words come first; the index's order breaks ties.
  const matched = lines
    .map((line, order) => {
      const own = new Set(taskWords(line));
      return { line, order, hits: words.filter((word) => own.has(word)).length };
    })
    .filter((entry) => entry.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.order - b.order)
    .slice(0, LEARNINGS_MAX)
    .map((entry) => learningTitle(entry.line));
  return learningsShape({ total: lines.length, matched, rel });
}

async function recall(targetDir, options) {
  const { runOpList } = require('../commands/op-list');
  const silent = { log() {}, error() {}, warn() {} };
  return runOpList({ args: [targetDir], options: { json: true, 'titles-only': true, ...options }, logger: silent });
}

/** The memory titles that match the task's words; none when the task has no word to match. */
async function matchedMemory(targetDir, task) {
  if (taskWords(task).length === 0) return { items: {} };
  try { return await recall(targetDir, { match: task, limit: String(MEMORY_MATCHED) }); } catch { return { items: {} }; }
}

// What the person keeps choosing in every project, beside this project's
// head: shown only when some decision earned it (operator-portfolio.js), so
// a store without one pays no byte; never listed twice (taken out of `items`).
function takeHabits(identity, items) {
  const habits = {};
  try {
    const { loadHabits } = require('./operator-portfolio');
    for (const habit of loadHabits(identity, { limit: HABITS_MAX })) {
      habits[habit.slug] = habit.title;
      delete items[habit.slug];
    }
  } catch { /* habits are a bonus line, never a failure */ }
  return habits;
}

async function memoryPart(targetDir, task, env) {
  if (String(env.AIOSON_OPERATOR_MEMORY || '').trim().toLowerCase() === 'false') return { off: true };
  let top;
  try { top = await recall(targetDir, { limit: String(MEMORY_TOP) }); } catch { return { unavailable: true, full: 'aioson op:list . --json --titles-only' }; }
  if (!top || !top.ok) return { unavailable: true, full: 'aioson op:list . --json --titles-only' };
  if (top.identity_source === 'anonymous-fallback') {
    return { identity_source: top.identity_source, skipped: 'anonymous identity: operator memory not loaded (set git user.email)' };
  }
  const matched = await matchedMemory(targetDir, task);
  const items = { ...(matched.items || {}) };
  for (const [slug, title] of Object.entries(top.items || {})) if (!(slug in items)) items[slug] = title;
  const total = Number(top.total) || Object.keys(items).length;
  const habits = takeHabits(top.identity, items);
  return memoryShape({ total, habits, items });
}

// The memory part in its printed order; `more` counts what neither `items`
// nor `habits` shows (they never share a slug).
function memoryShape({ total, habits, items }) {
  const shown = Object.keys(items).length + Object.keys(habits).length;
  return {
    total,
    ...(Object.keys(habits).length > 0 ? { habits } : {}),
    items,
    ...(total > shown ? { more: `${total - shown} more: aioson op:list . --json --titles-only --match="<task words>" (--limit=0: all)` } : {}),
    body: 'aioson op:show <slug>'
  };
}

function learningsShape({ total, matched, rel }) {
  return {
    total,
    ...(matched.length > 0 ? { matched } : {}),
    ...(total > matched.length ? { rest: `read ${rel} when the task or files change (${total - matched.length} line(s) not shown)` } : {})
  };
}

/**
 * The digest within DIGEST_BUDGET_BYTES as printed (compact JSON). Each part
 * caps its own count, but a full store, a full learnings index and five habits
 * together measured 3,625 B. The verdict, the project essentials and the
 * routing never shrink; titles leave from the least ranked — the memory head
 * first, then the matched lessons, then the habits — and every cut list keeps
 * counting what it left out and how to read it.
 */
function fitBudget(digest, budget = DIGEST_BUDGET_BYTES) {
  const size = () => Buffer.byteLength(JSON.stringify(digest));
  if (size() <= budget) return digest;
  const memory = digest.memory && digest.memory.items ? { ...digest.memory, habits: { ...(digest.memory.habits || {}) }, items: { ...digest.memory.items } } : null;
  const learnings = digest.learnings && Array.isArray(digest.learnings.matched) ? { ...digest.learnings, matched: [...digest.learnings.matched] } : null;
  const dropLast = (map) => {
    const slugs = Object.keys(map);
    if (slugs.length === 0) return false;
    delete map[slugs[slugs.length - 1]];
    return true;
  };
  const cuts = [
    memory && (() => dropLast(memory.items)),
    learnings && (() => learnings.matched.pop() !== undefined),
    memory && (() => dropLast(memory.habits))
  ].filter(Boolean);
  const refresh = () => {
    if (memory) digest.memory = memoryShape(memory);
    if (learnings) digest.learnings = learningsShape({ total: learnings.total, matched: learnings.matched, rel: LEARNINGS_INDEX });
  };
  for (const cut of cuts) {
    while (size() > budget && cut()) refresh();
  }
  return digest;
}

async function activeFeature(targetDir) {
  try {
    const { resolveActiveFeature } = require('../commands/feature-current');
    const active = await resolveActiveFeature(targetDir);
    const parked = active.awaiting_validation ? { awaiting_validation: active.awaiting_validation.feature } : {};
    if (active.ambiguous) return { ambiguous: active.candidates, ...parked };
    if (active.slug) return { slug: active.slug, ...parked, summary: 'aioson feature:current . --with-summary --json' };
    return active.awaiting_validation ? parked : null;
  } catch {
    return null;
  }
}

// Only the skew that breaks the session's next step: an older CLI driving a
// project a newer one updated, whose agents then name commands this CLI lacks,
// or a project still on agents this CLI knows by other names. Plain version lag
// is workflow:next's warning — after every release that is most projects, not
// worth bytes at every session start.
async function templateSkew(targetDir) {
  return sessionTemplateWarning(await inspectTemplateVersion(targetDir));
}

// A session of the AIOSON Play has databases at hand: said here, at every start, because a
// request that only names MySQL loads none of the Play docs. An older Play gives no list.
function playPart(env) {
  if (!insidePlay(env) || !env[DATABASES_ENV]) return null;
  return {
    databases: 'MySQL, MariaDB or PostgreSQL: use the ones the AIOSON Play keeps (aioson play:db status; create or switch --engine=mysql|mariadb|postgresql; reset --target=dev|test|shadow; the Play copies data before erasing); never search this computer for another (XAMPP, Laragon, Docker, services)'
  };
}

async function buildSessionDigest(targetDir, { task = '', env = process.env } = {}) {
  // Every session start records the project it opens (~/.aioson/projects.json):
  // what the operator chooses across projects is read from that list.
  const { recordProjectQuietly } = require('./project-registry');
  await recordProjectQuietly(targetDir, { env });
  const words = taskWords(task);
  const validation = await validationPart(targetDir);
  const learnings = learningsPart(targetDir, words);
  const memory = await memoryPart(targetDir, task, env);
  const feature = await activeFeature(targetDir);
  const rules = rulesCount(path.join(targetDir, '.aioson', 'rules'));
  const template = await templateSkew(targetDir);
  const play = playPart(env);
  return fitBudget({
    ok: true,
    ...validation,
    ...(template ? { template } : {}),
    ...(play ? { play } : {}),
    ...(rules > 0 ? { rules } : {}),
    ...(learnings ? { learnings } : {}),
    memory,
    ...(feature ? { feature } : {}),
    routing: 'active /agent: .aioson/agents/<agent>.md (it reads project.context.md itself); none: .aioson/docs/gateway/agent-routing.md'
  });
}

module.exports = { buildSessionDigest, fitBudget, ESSENTIAL_FIELDS, MEMORY_TOP, DIGEST_BUDGET_BYTES };
