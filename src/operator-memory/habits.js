'use strict';

/**
 * operator-memory — what a person keeps choosing in every project, proposed
 * as a habit only they can confirm.
 *
 * A decision widens to every project when a second project repeats it
 * (op:capture, equivalence.js). It never did: on a real store of 702
 * decisions, none was operator-wide, because each session words its decision
 * around the feature at hand ("na feature X, executar com um único @dev") and
 * a repeat in other words and other identifiers is, by design, not a repeat.
 * Yet the same store held the same choice in four, five, six projects.
 *
 * The choices AIOSON's own workflow asks of everyone — one @dev or parallel
 * lanes, DEV ↔ QA on its own, who closes and publishes, whether the briefing's
 * recommendations are taken as a whole, whether work lands on main — are a
 * short catalog, read here from each decision's own statement (en / pt-BR /
 * es, folded). A choice found in MIN_PROJECTS distinct projects (identity
 * sets merged when they share a key), and chosen in at least MIN_CONSISTENCY of
 * the projects that made the choice either way (one @dev against parallel
 * lanes), is a candidate. Nothing binds until the person accepts it
 * (op:profile --accept): it then becomes an operator-wide decision, which the
 * session digest already lists as a habit in every project. A declined one is
 * never proposed again; an accepted one stays fresh while new decisions keep
 * showing it (noteHabitEvidence, from op:capture) and ages out like any other
 * confirmation when they stop.
 */

const fs = require('node:fs');
const path = require('node:path');
const { getStorageRoot } = require('./storage');
const { foldText, parseList, projectSets } = require('./project-scope');
const { writeAtomicallySync } = require('../lib/feature-registry-storage');

const MIN_PROJECTS = 3;
const MIN_CONSISTENCY = 0.75;
const MAX_QUOTES = 5;
const MAX_GROUPS = 16;
const MAX_KEYS_PER_GROUP = 12;
const SLUG_PREFIX = 'habit-';
const HABIT_SIGNAL = 'confirmation';
const STATE_FILE = '_habits.json';

// A negation just before the phrase says the opposite: "nunca criar branch" is
// no vote for a branch, "sem lanes paralelas" none for lanes.
const NEGATED_BEFORE = /\b(?:nao|nunca|jamais|nem|sem|never|not|without|no|nor|ni|sin)\s+(?:\S+\s+){0,2}$/;

const CATALOG = [
  {
    id: 'single-dev',
    opposite: 'parallel-lanes',
    patterns: [
      /\b(?:um|uma|un|one|a) (?:unico|unica|so|solo|single) @?dev\b/, /\b@?dev (?:unico|solo)\b/, /\bunico @?dev\b/,
      /\bsingle @?dev\b/, /\bexecution: single\b/, /\bcom um @?dev\b/, /\bwith (?:one|a single) @?dev\b/,
      /\bcon un (?:solo |unico )?@?dev\b/
    ]
  },
  {
    id: 'parallel-lanes',
    opposite: 'single-dev',
    patterns: [
      /\blanes? (?:orquestrad|paralel|orchestrat|parallel)\w*/, /\b(?:frentes|equipes|carriles) (?:paralel|orquestrad)\w*/,
      /\bparallel (?:lanes|teams|fronts)\b/, /\bexecution: (?:lanes|orchestrated|parallel)\b/
    ]
  },
  {
    id: 'autopilot-cycle',
    signals: ['authorization'],
    patterns: [
      /\bautopilot\b/, /\b(?:em|in|en) modo automatico\b/, /\bin automatic mode\b/, /\bsem paus(?:a|as|ar)\b/,
      /\bsem parar entre\b/, /\bsem (?:pedir )?confirm\w* (?:etapa|cada|checkpoint|entre)\w*/, /\bate (?:o )?pass\b/,
      /\buntil (?:it )?pass(?:es)?\b/, /\bwithout (?:pausing|stopping|asking)\b/, /\bsin paus\w*/
    ]
  },
  {
    id: 'human-final-gate',
    patterns: [
      /\bgate humano\b/, /\bhuman gate\b/, /\bfeature:close (?:continua|fica|permanece|stays|remains)\b/,
      /\bsem (?:o )?(?:feature:close|fechamento automatico|fechar a feature|publica\w*|deploy)\b/,
      /\bwithout (?:feature:close|closing the feature|publishing|deploying)\b/, /\bsin (?:feature:close|publicar|desplegar)\b/
    ]
  },
  {
    id: 'accept-recommendations',
    patterns: [
      /\baceit\w* (?:todas )?(?:as )?recomendac\w*/, /\baccept\w* (?:all )?(?:the )?(?:agent'?s? )?recommendations\b/,
      /\bacept\w* (?:todas )?(?:las )?recomendaciones\b/
    ]
  },
  {
    id: 'main-branch-only',
    patterns: [
      /\b(?:direto|sempre|so|somente|apenas) na (?:branch )?main\b/, /\bsem (?:criar )?(?:uma )?branch\b/,
      /\bnunca criar (?:uma )?branch\b/, /\b(?:directly|always|only) on (?:the )?main\b/,
      /\bnever (?:create|open) (?:a )?(?:feature )?branch\b/, /\bdirectamente en main\b/
    ]
  }
];
const HABIT_IDS = CATALOG.map((habit) => habit.id);

function habitSlug(id) {
  return `${SLUG_PREFIX}${id}`;
}

/** True when `pattern` matches `folded` somewhere no negation governs. */
function affirmed(folded, pattern) {
  const re = new RegExp(pattern.source, 'g');
  let match;
  while ((match = re.exec(folded)) !== null) {
    if (!NEGATED_BEFORE.test(folded.slice(Math.max(0, match.index - 40), match.index))) return true;
  }
  return false;
}

/** The catalog ids a decision statement of `signalType` shows. */
function habitsShownBy(statement, signalType) {
  const folded = foldText(statement);
  return CATALOG
    .filter((habit) => !habit.signals || habit.signals.includes(signalType))
    .filter((habit) => habit.patterns.some((pattern) => affirmed(folded, pattern)))
    .map((habit) => habit.id);
}

/** Adds one project's identity set to `groups`, merging every group it shares a key with. */
function addProject(groups, keys, name) {
  const hits = groups.filter((group) => keys.some((key) => group.keys.has(key)));
  const merged = new Set(keys);
  for (const group of hits) for (const key of group.keys) merged.add(key);
  const named = [...hits.map((group) => group.name), name].find((value) => value && value !== 'project') || 'project';
  return [...groups.filter((group) => !hits.includes(group)), { keys: merged, name: named }];
}

// The habits themselves are no evidence for themselves.
const HABIT_FILES = new Set(HABIT_IDS.map((id) => `${habitSlug(id)}.md`));

function readDecisions(identity) {
  const dir = path.join(getStorageRoot(identity), 'decisions');
  if (!fs.existsSync(dir)) return [];
  const { parseDecisionFile } = require('./decision');
  const decisions = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.md') || HABIT_FILES.has(file)) continue;
    let decision;
    try { decision = parseDecisionFile(fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n')); } catch { decision = null; }
    if (decision) decisions.push(decision);
  }
  return decisions;
}

function emptyTally(id) {
  return { id, groups: [], decisions: 0, unplaced: 0, quotes: [] };
}

/** One decision's vote into the tally of each habit it shows. */
function countDecision(tally, decision, ids) {
  const sets = projectSets(decision);
  const names = parseList(decision.project_names);
  const quote = (decision.quotes || [])[0];
  for (const id of ids) {
    const entry = tally[id] || (tally[id] = emptyTally(id));
    entry.decisions += 1;
    if (sets.length === 0) entry.unplaced += 1;
    sets.forEach((set, i) => { entry.groups = addProject(entry.groups, set, names[i]); });
    if (quote && sets.length > 0 && entry.quotes.length < MAX_QUOTES && !entry.quotes.includes(quote)) entry.quotes.push(quote);
  }
}

/**
 * Every habit of the catalog the store shows, by id: the distinct projects
 * (identity groups), how many decisions, how many recorded no project, and a
 * few of the person's own words. A decision saved inside out (complaint.js)
 * is no evidence.
 */
function tallyHabits(identity) {
  const { archiveReason } = require('./archive');
  const { decisionStatement } = require('./frontmatter');
  const tally = {};
  for (const decision of readDecisions(identity)) {
    if (archiveReason(decision) === 'restates_complaint') continue;
    const ids = habitsShownBy(decisionStatement(decision), decision.signal_type);
    if (ids.length > 0) countDecision(tally, decision, ids);
  }
  return tally;
}

function readState(identity) {
  try {
    const state = JSON.parse(fs.readFileSync(path.join(getStorageRoot(identity), STATE_FILE), 'utf8'));
    return state && typeof state === 'object' ? state : {};
  } catch {
    return {};
  }
}

function writeState(identity, state) {
  writeAtomicallySync(path.join(getStorageRoot(identity), STATE_FILE), JSON.stringify(state, null, 2));
}

/** A habit forgotten with op:forget was said no to, like a declined one. */
function forgotten(identity, id) {
  const dir = path.join(getStorageRoot(identity), 'history');
  try { return fs.readdirSync(dir).some((file) => file.endsWith(`-${habitSlug(id)}.md`)); } catch { return false; }
}

/** 'accepted' | 'declined' | 'open'. */
function habitStatus(identity, id) {
  if (fs.existsSync(path.join(getStorageRoot(identity), 'decisions', `${habitSlug(id)}.md`))) return 'accepted';
  const declined = readState(identity).declined || {};
  return declined[id] || forgotten(identity, id) ? 'declined' : 'open';
}

function summarize(entry, opposite) {
  return {
    id: entry.id,
    projects: entry.groups.length,
    names: entry.groups.map((group) => group.name),
    decisions: entry.decisions,
    unplaced: entry.unplaced,
    quotes: entry.quotes,
    opposite_projects: opposite ? opposite.groups.length : 0
  };
}

function qualifies(summary) {
  return summary.projects >= MIN_PROJECTS && summary.projects / (summary.projects + summary.opposite_projects) >= MIN_CONSISTENCY;
}

/**
 * The habits ready to be proposed: open (never accepted nor declined), seen in
 * MIN_PROJECTS distinct projects, the opposite choice rare (MIN_CONSISTENCY). Most projects first.
 */
function habitCandidates(identity, tally = tallyHabits(identity)) {
  return CATALOG
    .map((habit) => (tally[habit.id] ? summarize(tally[habit.id], tally[habit.opposite]) : null))
    .filter((summary) => summary && qualifies(summary) && habitStatus(identity, summary.id) === 'open')
    .sort((a, b) => b.projects - a.projects || a.id.localeCompare(b.id));
}

/**
 * The person said yes: the habit becomes an operator-wide confirmation whose
 * projects are the ones it was seen in and whose quotes are their own words.
 * Only a habit that qualifies now can be accepted (a declined one included:
 * saying yes later is allowed). `{ ok: false, reason }` otherwise.
 */
function acceptHabit(identity, id, { title }) {
  if (!HABIT_IDS.includes(id)) return { ok: false, reason: 'unknown' };
  if (habitStatus(identity, id) === 'accepted') return { ok: false, reason: 'accepted' };
  const tally = tallyHabits(identity);
  const entry = tally[id];
  const opposite = tally[(CATALOG.find((habit) => habit.id === id) || {}).opposite];
  if (!entry || !qualifies(summarize(entry, opposite))) return { ok: false, reason: 'not_candidate', projects: entry ? entry.groups.length : 0 };
  const groups = entry.groups.slice(0, MAX_GROUPS);
  const { promoteProposal } = require('./decision');
  const decision = promoteProposal({
    identity,
    scope: 'operator',
    proposal: {
      slug: habitSlug(id),
      signal_type: HABIT_SIGNAL,
      proposal: title,
      quotes: entry.quotes,
      source_agent: 'op-profile',
      project_sets: groups.map((group) => [...group.keys].slice(0, MAX_KEYS_PER_GROUP)),
      project_names: groups.map((group) => group.name)
    }
  });
  const state = readState(identity);
  if (state.declined && state.declined[id]) {
    delete state.declined[id];
    writeState(identity, state);
  }
  return { ok: true, slug: decision.slug, projects: groups.length };
}

/** The person said no: never proposed again; an accepted one goes to history/. */
function declineHabit(identity, id, { now = Date.now() } = {}) {
  if (!HABIT_IDS.includes(id)) return { ok: false, reason: 'unknown' };
  const wasAccepted = habitStatus(identity, id) === 'accepted';
  if (wasAccepted) require('./decision').forgetEntry(identity, habitSlug(id));
  const state = readState(identity);
  writeState(identity, { ...state, declined: { ...(state.declined || {}), [id]: new Date(now).toISOString() } });
  return { ok: true, forgotten: wasAccepted };
}

/**
 * A decision just saved or reinforced that shows an accepted habit is fresh
 * evidence for it: the habit is reinforced, so it ages only when the person
 * stops choosing it. Best-effort; the slugs it reinforced.
 */
function noteHabitEvidence(identity, { statement, signalType, quote = null, except = null }) {
  const reinforced = [];
  for (const id of habitsShownBy(statement, signalType)) {
    // The capture that reinforced the habit itself already counted.
    if (habitSlug(id) === except || habitStatus(identity, id) !== 'accepted') continue;
    try {
      if (require('./decision').reinforceDecision(identity, habitSlug(id), { quote })) reinforced.push(habitSlug(id));
    } catch { /* evidence is a bonus, never a failure */ }
  }
  return reinforced;
}

module.exports = {
  HABIT_IDS,
  MIN_PROJECTS,
  habitSlug,
  habitsShownBy,
  tallyHabits,
  habitCandidates,
  acceptHabit,
  declineHabit,
  noteHabitEvidence
};
