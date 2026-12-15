'use strict';

/**
 * aioson op:profile — the operator's portfolio across this machine's projects.
 *
 * What a person usually chooses (project type, framework, language,
 * Autopilot, test runner, size, design), the defaults a new project would be
 * offered (operator-portfolio.js: clear majorities only), the projects behind
 * the CLI version, the standing decisions proven in more than one project, and
 * the habits the person's own decisions show in several projects, waiting for
 * a yes or a no (operator-memory/habits.js). Read-only, except `--scan=<folder>`,
 * which records the AIOSON projects found under that folder
 * (project-registry.js) before answering, and `--accept=<habit>` /
 * `--decline=<habit>`, which write the answer to the operator's store.
 *
 *   aioson op:profile [path] [--scan=<folder>] [--depth=<n>] [--accept=<habit>|--decline=<habit>] [--json]
 */

const path = require('node:path');
const { positionalArgs, openCommand, commandFailure, projectTranslator } = require('../operator-memory/command-context');
const { recordProjects, scanForProjects, registryPath } = require('../lib/project-registry');
const { printable } = require('../lib/terminal-text');
const { buildPortfolio, FIELDS } = require('../lib/operator-portfolio');
const habits = require('../operator-memory/habits');

const HELP = 'op:profile [path] [--scan=<folder>] [--depth=<n>] [--accept=<habit>|--decline=<habit>] [--json] — what you usually choose across the AIOSON projects this machine recorded (type, framework, language, Autopilot, tests, size, design), the defaults a new project is offered (clear majorities only), projects behind this CLI, decisions standing in two or more projects, and the habits your decisions show in three or more projects: --accept=<habit> makes one apply in every project, --decline=<habit> never asks again. Every session records the project it opens; --scan imports the projects already under a folder (default depth 3).';

function cliVersion() {
  try { return require('../../package.json').version; } catch { return null; }
}

function identityFor(dir) {
  try {
    const { resolveIdentity, readGitEmail } = require('../operator-memory/identity');
    const resolved = resolveIdentity({ emailReader: () => readGitEmail(dir) });
    return resolved.source === 'anonymous-fallback' ? null : resolved.identity;
  } catch {
    return null;
  }
}

async function scan(options, logger) {
  if (options.scan === undefined) return { scanned: null };
  if (typeof options.scan !== 'string' || !options.scan.trim()) {
    return { failure: commandFailure(options, logger, 'op:profile — --scan needs a folder: --scan=<folder>.') };
  }
  const depth = options.depth === undefined ? 3 : Number(options.depth);
  if (!Number.isInteger(depth) || depth < 0 || depth > 6) {
    return { failure: commandFailure(options, logger, 'op:profile — --depth must be a whole number from 0 to 6.') };
  }
  const root = path.resolve(options.scan);
  const found = scanForProjects(root, { depth });
  const recorded = await recordProjects(found, { force: true });
  return { scanned: { root, found: found.length, added: recorded.added.length, skipped: recorded.skipped.length, ...(recorded.disabled ? { disabled: true } : {}) } };
}

function label(t, field, value) {
  if (field === 'auto_handoff') return t(`cli.op_profile.value_${value === 'true' ? 'on' : 'off'}`);
  return printable(value);
}

// Names, values and titles come from other projects' files: a human line
// prints them without terminal control sequences (terminal-text.js).
function printProfile(logger, t, portfolio, scanned) {
  if (scanned) logger.log(t('cli.op_profile.scanned', { ...scanned, root: printable(scanned.root) }));
  if (portfolio.projects === 0) {
    logger.log(t('cli.op_profile.empty'));
    return;
  }
  const latest = portfolio.recent[0] ? `${printable(portfolio.recent[0].name)}, ${printable(String(portfolio.recent[0].last_seen || '').slice(0, 10))}` : '-';
  logger.log(t('cli.op_profile.header', { count: portfolio.projects, latest }));
  for (const field of FIELDS) {
    const tally = portfolio.choices[field];
    if (!tally || tally.length === 0) continue;
    const line = tally.slice(0, 5).map((entry) => `${label(t, field, entry.value)} ${entry.count}`).join(' · ');
    logger.log(`  ${t(`cli.op_profile.label_${field}`)}: ${line}`);
  }
  const picks = Object.entries(portfolio.suggested).map(([field, pick]) => `${t(`cli.op_profile.label_${field}`)} ${label(t, field, pick.value)} (${pick.count}/${pick.of})`);
  logger.log(picks.length > 0 ? t('cli.op_profile.suggested', { list: picks.join(', ') }) : t('cli.op_profile.no_suggestion'));
  if (portfolio.habits.length > 0) {
    logger.log(t('cli.op_profile.habits_header'));
    for (const habit of portfolio.habits) logger.log(`  - ${printable(habit.title)} (${habit.slug})`);
  } else {
    logger.log(t('cli.op_profile.habits_none'));
  }
  if (portfolio.outdated) printVersions(logger, t, portfolio.outdated, portfolio.projects);
}

const habitKey = (id) => `cli.op_profile.habit_${id.replace(/-/g, '_')}`;

// Each candidate with its evidence and the two answers, in the project's language.
function printCandidates(logger, t, candidates) {
  if (candidates.length === 0) return;
  logger.log(t('cli.op_profile.candidates_header'));
  for (const candidate of candidates) {
    const unplaced = candidate.unplaced > 0 ? t('cli.op_profile.candidate_unplaced', { count: candidate.unplaced }) : '';
    const names = candidate.names.map(printable).join(', ');
    logger.log(t('cli.op_profile.candidate_line', { title: t(habitKey(candidate.id)), count: candidate.projects, names, unplaced }));
    logger.log(t('cli.op_profile.candidate_answer', { id: candidate.id }));
  }
}

// Why a habit cannot be accepted, in the words of the reason acceptHabit gave.
function refusalReason(result) {
  if (result.reason === 'accepted') return 'it is already accepted';
  if (result.reason === 'opposite_common') {
    return `the opposite choice (${result.opposite}) shows in ${result.opposite_projects} of the ${result.projects + result.opposite_projects} projects that made this choice either way`;
  }
  return `it is not seen in ${habits.MIN_PROJECTS} projects yet (${result.projects || 0} now)`;
}

/** What `--accept` / `--decline` ask, or the message refusing the flags. */
function habitRequest(options, identity) {
  // Two answers at once are no answer: neither is written.
  if (options.accept !== undefined && options.decline !== undefined) {
    return { error: 'op:profile — --accept and --decline cannot be used together: answer one habit at a time.' };
  }
  const accept = options.accept !== undefined;
  const id = accept ? options.accept : options.decline;
  if (typeof id !== 'string' || !habits.HABIT_IDS.includes(id)) {
    return { error: `op:profile — ${accept ? '--accept' : '--decline'} needs one of: ${habits.HABIT_IDS.join(', ')}.` };
  }
  // An anonymous store is no one's: it holds no answer.
  if (!identity) return { error: 'op:profile — no operator identity here (set git user.email): a habit answer needs the store it belongs to.' };
  return { accept, id };
}

/** `--accept=<habit>` / `--decline=<habit>`: the person's answer, written under the store lock. */
async function answerHabit(where, identity, options, logger) {
  const { error, accept, id } = habitRequest(options, identity);
  if (error) return { failure: commandFailure(options, logger, error) };
  const t = projectTranslator(where.dir, options);
  const title = t(habitKey(id));
  const { withStoreLock } = require('../operator-memory/store-lock');
  const result = await withStoreLock(identity, () => (accept ? habits.acceptHabit(identity, id, { title }) : habits.declineHabit(identity, id)));
  if (!result.ok) {
    return { failure: commandFailure(options, logger, `op:profile — ${id} cannot be accepted: ${refusalReason(result)}.`) };
  }
  const answer = { id, answer: accept ? 'accepted' : 'declined', ...result };
  if (!options.json && logger) {
    logger.log(t(`cli.op_profile.habit_${answer.answer}`, { title, slug: habits.habitSlug(id) }));
  }
  return { answer };
}

function candidatesFor(identity) {
  if (!identity) return [];
  try { return habits.habitCandidates(identity); } catch { return []; }
}

const namedVersions = (entries) => entries.map((entry) => (entry.version ? `${printable(entry.name)} ${printable(entry.version)}` : printable(entry.name))).join(', ');

// A version that is missing or not SemVer is neither behind nor current: it
// gets its own line, so a project is never silently left out of the count.
function printVersions(logger, t, outdated, total) {
  if (outdated.count > 0) {
    logger.log(t('cli.op_profile.outdated', { count: outdated.count, total, current: outdated.current, oldest: namedVersions(outdated.oldest) }));
  }
  if (outdated.unknown && outdated.unknown.count > 0) {
    logger.log(t('cli.op_profile.outdated_unknown', { count: outdated.unknown.count, total, projects: namedVersions(outdated.unknown.projects) }));
  }
}

async function runOpProfile({ args = [], options = {}, logger }) {
  if (options.help === true || args.includes('--help') || args.includes('-h')) {
    if (options.json) return { ok: true, help: true, usage: HELP };
    if (logger) logger.log(HELP);
    return { ok: true };
  }
  const where = openCommand('op:profile', positionalArgs(args)[0], options, logger);
  if (where.failure) return where.failure;
  const scanned = await scan(options, logger);
  if (scanned.failure) return scanned.failure;
  const identity = identityFor(where.dir);
  const answering = options.accept !== undefined || options.decline !== undefined;
  const answered = answering ? await answerHabit(where, identity, options, logger) : {};
  if (answered.failure) return answered.failure;

  const portfolio = { ...buildPortfolio({ identity, cliVersion: cliVersion() }), habit_candidates: candidatesFor(identity) };
  const result = { ok: true, registry: registryPath(), ...(scanned.scanned ? { scanned: scanned.scanned } : {}), ...(answered.answer ? { answer: answered.answer } : {}), ...portfolio };
  if (!options.json && logger) printAll(logger, projectTranslator(where.dir, options), portfolio, scanned.scanned);
  return result;
}

function printAll(logger, t, portfolio, scanned) {
  printProfile(logger, t, portfolio, scanned);
  // The habits come from the decision store, not the project registry: shown even when it is empty.
  printCandidates(logger, t, portfolio.habit_candidates);
}

module.exports = { runOpProfile };
