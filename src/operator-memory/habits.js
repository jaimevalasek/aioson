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
 * es, folded); a prohibition is never a vote for what it forbids ("pare de
 * commitar direto na main" offered "work on main" to the person who said it).
 * A choice found in MIN_PROJECTS distinct projects (identity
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

// A negation in the phrase's own clause, at most NEGATION_REACH words before
// it, says the opposite: "nunca criar branch", "pare de usar lanes", "don't
// commit on main", "evite", "proibido" are no vote for what they forbid. The
// negations are equivalence.js's (folded en / pt-BR / es; the bare "no" there is
// the Portuguese "in the", "commitar no repo"). A clause ends at punctuation or
// at the turn to what is wanted ("mas", "but").
const NEGATION_REACH = 4;
const CLAUSE_BREAK = /[,;.!?:()](?=\s|$)|\s(?:mas|but|pero|porem|however|e sim)\s/g;
// Words between the negation and the phrase that never move it out of reach:
// "não é (mais) para usar", "não quero que você use", "I don't want you to
// use", "do not under any circumstances commit".
const NEGATION_FILLER = /\b(?:e|eh) (?:mais )?(?:para|pra)\b|\b(?:quero|queremos|quer|quiero|quiere|want|wants|wanted) (?:que|you to|that)(?: (?:voce|vc|tu|usted|you))?\b|\bunder any circumstances?\b|\b(?:ever|please|por favor)\b/g;
// A negation of stopping keeps the choice ("não pare até o PASS", "don't stop
// until it passes", "não esqueça de", "don't forget to", "nunca deixe de",
// "don't hesitate to", "não desligue"), and so does "no problem" ("sem
// problema usar", "no problem with"): read before any negation is counted.
const AFFIRMING = new RegExp([
  String.raw`\b(?:nao|nunca|jamais|never|not|(?:do|does|did|wo|ca|should|must)n'?t)\s+(?:(?:se|me|voce|you)\s+)?(?:par(?:e|em|ar)|esquec(?:a|am|er)|deix(?:e|em|ar)|hesit(?:e|em|ar|ate)|deslig(?:ue|uem|ar)|desativ(?:e|em|ar)|stop|forget|quit|cease|disable|turn off)\b(?:\s+(?:de|to|em))?`,
  String.raw`\b(?:sem|nenhum|no|nao (?:tem|ha|vejo|e))\s+problem(?:as?|s)?\b(?:\s+(?:em|com|with))?`
].join('|'), 'g');
// A refusal said without a negation word, before the phrase: "nada de", "chega
// de", "deixe de", "desligue", "turn off", or the phrase named as what gives
// way ("em vez de commitar direto na main", "instead of parallel lanes").
const REFUSAL = /\b(?:nada de|chega de|deix(?:e|em|ar|a) de|par(?:e|em|ar) com|deslig(?:ue|uem|ar|a)|desativ(?:e|em|ar|a)|turn(?:ing)? off|disabl(?:e|es|ed|ing)|(?:em )?vez de|(?:ao )?inves de|(?:no |en )?lugar de|instead of|rather than|em hipotese alguma|de (?:forma|maneira|jeito|modo) alguma?)\b/;
// The bare "no" is the English refusal ("no parallel lanes") or the Portuguese
// "in the" ("rodar no autopilot"). No single token decides: "do", "e", "o",
// "um" and the "com" of an address are English text too. Portuguese is read
// from its own words outnumbering the English and Spanish ones (whole tokens,
// so "github.com" is no "com"), a verb right before the "no" counting as one
// ("seguir no autopilot"). A tie reads as the refusal: a missed habit costs a
// question, an inverted one binds every project.
const PT_WORDS = new Set(['e', 'o', 'os', 'na', 'nas', 'da', 'das', 'em', 'um', 'uma', 'nao', 'ao', 'aos', 'pelo', 'pela', 'voce', 'vc',
  'isso', 'sempre', 'tambem', 'entao', 'neste', 'nesta', 'deste', 'desta', 'nesse', 'nessa', 'com', 'sem', 'ate', 'quando', 'pode', 'ou',
  'pra', 'direto', 'somente']);
const OTHER_WORDS = new Set(['the', 'this', 'that', 'these', 'those', 'with', 'without', 'and', 'of', 'to', 'in', 'on', 'at', 'is', 'are',
  'it', 'we', 'you', 'your', 'our', 'here', 'there', 'when', 'each', 'every', 'all', 'any', 'not', 'only', 'should', 'must', 'will', 'be',
  'by', 'from', 'or', 'but', 'if', 'an', 'i', 'one', 'for', 'work', 'using', 'always', 'never',
  'el', 'los', 'las', 'en', 'con', 'sin', 'y', 'del', 'pero', 'muy', 'cuando', 'hay', 'son', 'usted', 'ahora', 'siempre', 'tambien', 'un', 'una']);
const VERB_BEFORE_NO = /\b[a-z]{2,}(?:ar|ir)\s+no\b/;
// The phrase refused right after it is said: "lanes paralelas: não", "commitar
// direto na main é proibido", "parallel lanes are not allowed", "direto na main
// não, abra uma branch", "commit direto na main nunca mais", "lanes paralelas
// não devem ser usadas", "parallel lanes should not be used". "Não é problema"
// and "is not negotiable" refuse nothing.
const FORBIDDEN_AFTER = new RegExp(String.raw`^\s*(?:${[
  String.raw`:\s*(?:nao|no|not|never|nunca|jamais)\b`,
  String.raw`(?:(?:e|esta|estao|fica|ficam|sao|is|are|es|estan|son)\s+)?(?:(?:totalmente|terminantemente|strictly|completely)\s+)?(?:proibid\w*|vetad\w*|forbidden|prohibited|banned|not (?:allowed|permitted)|nao (?:e |esta )?(?:permitid\w*|autorizad\w*)|no (?:esta )?permitid\w*|prohibid\w*)\b`,
  String.raw`\??\s*(?:nao|nunca|jamais|not|never)\s*(?:[,.;!]|$)`,
  String.raw`(?:nunca mais|nao mais|never again|no more|not anymore)\b`,
  String.raw`(?:nao|nunca|jamais)\s+(?!e\s+(?:um\s+)?(?:problema|negociavel|opcional))(?:dev\w+|pod\w+|e|sao|sera\w*|vai|vao|funciona\w*|serve\w*|da|dao|quer\w+|us[ae]\w*)\b`,
  String.raw`(?:should|must|shall|can|may|will|is|are|was|were)(?:\s+(?:not|never)\b|n't\b|not\b)(?!\s+(?:an?\s+)?(?:problem|issue|concern|negotiable|optional|forbidden|prohibited|banned)\b)`
].join('|')})`);

// "dev" is the @dev agent, never a modifier ("a single dev server", "dev
// build") nor a person ("com um dev sênior", "a human dev").
const DEV = String.raw`@?dev\b(?![-\s]*(?:servers?|servidor\w*|environment|env|ambiente|build|branch|mode|modo|database|db|banco|containers?|instance|instancia|port|porta|dependenc\w*|deps?|tool\w*|setup|stage|script|machine|maquina|url|domain|dominio|senior|junior|pleno|sr|jr|human\w*|person|pessoa|team|time|equipe)\b)`;
const dev = (before) => new RegExp(String.raw`\b${before}${DEV}`);

// `patterns` affirm the choice; `negated` forms carry their own negation ("sem
// branch", "never create a branch"). An exclusion forbids what it names, so it
// votes only through a negated form (votingPatterns).
const CATALOG = [
  {
    id: 'single-dev',
    opposite: 'parallel-lanes',
    patterns: [
      dev('(?:um|uma|un|one|a) (?:unico|unica|so|solo|single) '), /\b@?dev (?:unico|solo)\b/, dev('unico '),
      dev('single '), /\bexecution: single\b/, dev('com um '), dev('with (?:one|a single) '),
      dev('con un (?:solo |unico )?')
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
      /\bautopilot\b/, /\b(?:em|in|en) modo automatico\b/, /\bin automatic mode\b/, /\bate (?:o )?pass\b/,
      /\buntil (?:it )?pass(?:es)?\b/
    ],
    negated: [
      /\bsem paus(?:a|as|ar)\b/, /\bsem parar entre\b/, /\bsem (?:pedir )?confirm\w* (?:etapa|cada|checkpoint|entre)\w*/,
      /\bwithout (?:pausing|stopping|asking)\b/, /\bsin paus\w*/
    ]
  },
  {
    // Who closes the feature. "Sem publicar no npm", "without deploying" say
    // nothing about it: a one-time step skipped, not the end of every cycle.
    id: 'human-final-gate',
    patterns: [/\bgate humano\b/, /\bhuman gate\b/, /\bfeature:close (?:continua|fica|permanece|stays|remains)\b/],
    negated: [
      /\bsem (?:o )?(?:feature:close|fechamento automatico|fechar a feature)\b/,
      /\bwithout (?:feature:close|closing the feature)\b/, /\bsin (?:feature:close|cerrar la feature)\b/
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
      /\b(?:direto|sempre|so|somente|apenas) na (?:branch )?main\b/, /\b(?:directly|always|only) on (?:the )?main\b/,
      /\bdirectamente en main\b/
    ],
    negated: [
      /\bsem (?:criar )?(?:uma )?branch\b/, /\bnunca criar (?:uma )?branch\b/, /\bnever (?:create|open) (?:a )?(?:feature )?branch\b/
    ]
  }
];
const HABIT_IDS = CATALOG.map((habit) => habit.id);

function habitSlug(id) {
  return `${SLUG_PREFIX}${id}`;
}

/** The words of `before` a negation may govern: its own clause, fillers out, the last NEGATION_REACH. */
function negationWindow(before) {
  let start = 0;
  for (const brk of before.matchAll(CLAUSE_BREAK)) start = brk.index + brk[0].length;
  const words = before.slice(start).replace(NEGATION_FILLER, ' ').split(/\s+/).filter(Boolean);
  return words.slice(-NEGATION_REACH).join(' ');
}

/** True when `folded` reads as Portuguese: its own words outnumber the English and Spanish ones. */
function readsAsPortuguese(folded) {
  let score = VERB_BEFORE_NO.test(folded) ? 1 : 0;
  for (const token of folded.split(/\s+/)) {
    const word = token.replace(/^[^a-z]+|[^a-z]+$/g, '');
    if (PT_WORDS.has(word)) score += 1;
    else if (OTHER_WORDS.has(word)) score -= 1;
  }
  return score > 0;
}

/** True when the words before a phrase (`window`) refuse it; `folded` is the whole statement. */
function refusedBefore(window, folded) {
  const { signature } = require('./equivalence');
  const rest = window.replace(AFFIRMING, ' ');
  if (signature(rest).negations > 0 || REFUSAL.test(rest)) return true;
  return /\bno$|\bno\s/.test(rest) && !readsAsPortuguese(folded);
}

/** True when a negation governs the phrase found at `index` (`length` long) of `folded`. */
function negatedAt(folded, index, length) {
  if (refusedBefore(negationWindow(folded.slice(0, index)), folded)) return true;
  return FORBIDDEN_AFTER.test(folded.slice(index + length));
}

/** True when `pattern` matches `folded` somewhere no negation governs. */
function affirmed(folded, pattern) {
  const re = new RegExp(pattern.source, 'g');
  let match;
  while ((match = re.exec(folded)) !== null) {
    if (!negatedAt(folded, match.index, match[0].length)) return true;
  }
  return false;
}

/** The forms of `habit` a decision of `signalType` can vote through. */
function votingPatterns(habit, signalType) {
  const negated = habit.negated || [];
  return signalType === 'exclusion' ? negated : [...habit.patterns, ...negated];
}

/**
 * The catalog ids a decision statement of `signalType` shows. A prohibition
 * never votes for what it forbids: a negated phrase is no vote, and an
 * exclusion counts only through a form that is itself a refusal ("nunca criar
 * branch" is a vote for working on main).
 */
function habitsShownBy(statement, signalType) {
  const folded = foldText(statement);
  return CATALOG
    .filter((habit) => !habit.signals || habit.signals.includes(signalType))
    .filter((habit) => votingPatterns(habit, signalType).some((pattern) => affirmed(folded, pattern)))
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

// Read as every decision is (frontmatter.js): an editor's BOM or CRLF never
// hides one from the tally.
function readDecisions(identity) {
  const dir = path.join(getStorageRoot(identity), 'decisions');
  if (!fs.existsSync(dir)) return [];
  const { parseDecisionFile } = require('./decision');
  const { readMemoryFile } = require('./frontmatter');
  const decisions = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.md') || HABIT_FILES.has(file)) continue;
    let decision;
    try { decision = parseDecisionFile(readMemoryFile(path.join(dir, file))); } catch { decision = null; }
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
    // trimStart drops an editor's BOM, which JSON.parse refuses.
    const state = JSON.parse(fs.readFileSync(path.join(getStorageRoot(identity), STATE_FILE), 'utf8').trimStart());
    return state && typeof state === 'object' ? state : {};
  } catch {
    return {};
  }
}

function writeState(identity, state) {
  writeAtomicallySync(path.join(getStorageRoot(identity), STATE_FILE), JSON.stringify(state, null, 2));
}

// history/ names a forgotten entry `<ISO stamp>-<slug>.md` (decision.js historyPath).
const HISTORY_STAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z`;

/**
 * The habit a history/ file name records as forgotten (`<stamp>-habit-<id>.md`),
 * or null. The whole slug is the habit's: a forgotten decision whose own slug
 * merely ends like one ("review-habit-single-dev") says nothing about the habit.
 */
function forgottenHabitId(file) {
  return HABIT_IDS.find((id) => new RegExp(`^${HISTORY_STAMP}-${habitSlug(id)}\\.md$`).test(String(file))) || null;
}

/** A habit forgotten with op:forget was said no to, like a declined one. */
function forgotten(identity, id) {
  const dir = path.join(getStorageRoot(identity), 'history');
  try { return fs.readdirSync(dir).some((file) => forgottenHabitId(file) === id); } catch { return false; }
}

/** 'accepted' | 'declined' | 'open'. */
function habitStatus(identity, id) {
  if (fs.existsSync(path.join(getStorageRoot(identity), 'decisions', `${habitSlug(id)}.md`))) return 'accepted';
  const declined = readState(identity).declined || {};
  return declined[id] || forgotten(identity, id) ? 'declined' : 'open';
}

/**
 * history/ keeps a forgotten habit for a year, then the sweep deletes it
 * (housekeeping.js): before the files named in `files` go, the "no" an op:forget said
 * moves to the state file, where it lasts. A habit accepted again since is no
 * refusal. The ids recorded.
 */
function keepForgottenRefusals(identity, files, { now = Date.now() } = {}) {
  const ids = [...new Set(files.map((file) => forgottenHabitId(path.basename(file))))]
    .filter((id) => id && habitStatus(identity, id) !== 'accepted');
  const state = readState(identity);
  const declined = { ...(state.declined || {}) };
  const fresh = ids.filter((id) => !declined[id]);
  if (fresh.length === 0) return [];
  for (const id of fresh) declined[id] = new Date(now).toISOString();
  writeState(identity, { ...state, declined });
  return fresh;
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
 * Why a habit that does not qualify cannot be accepted: too few projects
 * (`not_candidate`), or enough of them but the opposite choice too common
 * (`opposite_common`, with the opposite's id and project count).
 */
function refusal(summary, oppositeId) {
  const projects = summary ? summary.projects : 0;
  if (projects < MIN_PROJECTS) return { ok: false, reason: 'not_candidate', projects };
  return { ok: false, reason: 'opposite_common', projects, opposite: oppositeId, opposite_projects: summary.opposite_projects };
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
  const oppositeId = (CATALOG.find((habit) => habit.id === id) || {}).opposite;
  const summary = entry ? summarize(entry, tally[oppositeId]) : null;
  if (!summary || !qualifies(summary)) return refusal(summary, oppositeId);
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
 * stops choosing it. A prohibition of the habit shows none (habitsShownBy), so
 * "pare de commitar direto na main" never keeps "direto na main" fresh.
 * Best-effort; the slugs it reinforced.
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
  noteHabitEvidence,
  keepForgottenRefusals,
  forgottenHabitId
};
