'use strict';

/**
 * aioson feature:current — resolve the active feature slug deterministically.
 *
 * Single source of truth for "which feature is active right now", so every spec
 * agent (product, sheldon, planner, and any optional specialist)
 * resolves the SAME {slug} instead of re-guessing and colliding on bare paths
 * (design-doc.md, readiness.md, scope-check.md, ui-spec.md, sheldon-enrichment.md).
 *
 * Resolution order:
 *   0. inside a live session (`live:start` exported its key to this process):
 *      the feature that session works on (src/lib/session-feature.js). Another
 *      session registering or advancing another feature never changes it.
 *      Without one, the feature this host chat named (src/lib/chat-session.js).
 *      A lane worker that named none: the feature it was dispatched for
 *      (AIOSON_FEATURE, source `lane`).
 *   1. project-pulse.md `active_feature` (when set and not the `(none)` sentinel)
 *   2. the single `in_progress` row in features.md (unambiguous fallback)
 *   3. empty — genuine project-level work, no active feature
 *
 * A feature awaiting validation (final QA handed it to the owner) is parked,
 * not closed. The session or chat that named it still answers it, with
 * `awaiting_validation` beside the slug. When only the pulse names it, the
 * feature that happens to be in progress is never handed over in its place:
 * the answer is `ambiguous`, and `awaiting_validation` names the parked one.
 *
 * A session or chat that named no feature never gets, from 1 or 2, a feature
 * another session of this folder is on (src/lib/open-fronts.js): the answer is
 * `ambiguous`, with `held_by_other_chat` or `held_by_other_session`.
 *
 * When more than one feature is `in_progress`, the result is `ambiguous`: no slug
 * is guessed, and the caller must disambiguate (ask the user) rather than
 * silently overwrite another feature's artifact. Inside a live session that
 * has named no feature this holds BEFORE the pulse is read: the pulse is one
 * per project and may be another session's. An ambiguous answer lists as
 * `candidates` only the features in progress no other session holds, and its
 * `hint` says what to do.
 *
 * Usage:
 *   aioson feature:current .            # prints the slug (or nothing) to stdout
 *   aioson feature:current . --json     # { ok, slug, source, ambiguous, candidates[, held_by_*, awaiting_validation, hint] }
 */

const path = require('node:path');
const { readProjectPulse, parseFeaturesMap, readFileSafe, contextDir } = require('../preflight-engine');
const { readSessionFeature } = require('../lib/session-feature');
const { describeChat } = require('../lib/chat-session');
const { otherActiveFronts, describeFront } = require('../lib/open-fronts');
const { canonicalStatus } = require('../lib/feature-registry');
const { validateFeatureSlug } = require('../verification/path-policy');

// Values that mean "no active feature" rather than a real slug.
const NONE_SENTINELS = new Set(['', '(none)', 'none', 'null', '-', 'n/a']);

function normalizeSlug(value) {
  return String(value == null ? '' : value).trim();
}

function isNone(value) {
  return NONE_SENTINELS.has(normalizeSlug(value).toLowerCase());
}

// A feature the registry already closed is nobody's current work.
const CLOSED_STATUSES = new Set(['done', 'abandoned']);

// Handed to the owner by final QA: no stage runs on it until it is resumed.
const PARKED_STATUS = 'awaiting_validation';

// The value a lane worker's AIOSON_LIVE_SESSION carries (adapters/base.js).
const LANE_SESSION = 'none';

// `held_by_other_chat` keeps its earlier shape for a chat; a live session is `held_by_other_session`.
function heldFields(holder) {
  return holder.kind === 'chat'
    ? { held_by_other_chat: { chat: holder.key, hosts: holder.hosts, feature: holder.feature, minutes_ago: holder.minutes_ago } }
    : { held_by_other_session: { session: holder.key, agent: holder.agent, feature: holder.feature, minutes_ago: holder.minutes_ago } };
}

function describeHolder(holder) {
  return holder.kind === 'chat' ? describeChat(holder) : describeFront({ kind: 'live', agent: holder.agent, minutes_ago: holder.minutes_ago });
}

// What an agent does with an ambiguous answer, in the answer itself: a kernel
// that reads `--json` needs no rule of its own for it.
function ambiguityHint(candidates, holder, parked) {
  const name = 'then name it on the next command that takes one (`--feature=<slug>`, or `workflow:next --expect-feature=<slug>`)';
  const free = candidates.length > 0 ? ` In progress and nobody else's: ${candidates.join(', ')}.` : '';
  if (holder) {
    return `${holder.feature} is the front of ${describeHolder(holder)} in this folder. If the user or phase kickoff already named the feature, bind it here with \`context:brief --agent=dev --feature=<slug>\` for DEV or \`workflow:next --expect-feature=<slug>\` for routing. Otherwise ask the user which feature this session continues, ${name}.${free}`;
  }
  if (parked) {
    return `${parked.feature}, the last feature worked on here, is awaiting the owner's validation. Use the feature the request names; if it names none, ask which one this session continues, ${name}.${free} To reopen ${parked.feature}: \`${parked.resume}\`. A feature the owner set aside leaves this choice with \`aioson feature:triage . --pause=<slug>\`.`;
  }
  return `More than one feature is in progress and this session named none: ask the user which feature this session continues, ${name}.${free}`;
}

// The ambiguous answer: the held features are no candidates, and `hint` says what to do.
function ambiguous(source, candidates, holder, parked = null) {
  return { slug: '', source, ambiguous: true, candidates, ...(holder ? heldFields(holder) : {}), ...parkedField(parked), hint: ambiguityHint(candidates, holder, parked) };
}

function parkedField(parked) {
  return parked ? { awaiting_validation: parked } : {};
}

// The parked feature an answer names: how to reopen it, its report, and the
// features in progress a caller could pick instead.
function parkedFeature(slug, inProgress) {
  const { resume, report } = require('../lib/qa-handoff').validationCommands(slug);
  return { feature: slug, resume, report, in_progress: inProgress };
}

// The feature a lane worker was dispatched for (AIOSON_FEATURE, set beside
// AIOSON_LIVE_SESSION=none by adapters/base.js laneEnv), or null.
function laneFeature(env) {
  if (String((env && env.AIOSON_LIVE_SESSION) || '').trim() !== LANE_SESSION) return null;
  const validation = validateFeatureSlug(String((env && env.AIOSON_FEATURE) || ''));
  return validation.ok ? validation.feature_slug : null;
}

// The features.md rows in progress, in file order, each once.
function inProgressSlugs(map) {
  const inProgress = [];
  for (const [slug, status] of map.entries()) {
    if (normalizeSlug(status).toLowerCase() === 'in_progress' && !inProgress.includes(slug)) {
      inProgress.push(slug);
    }
  }
  return inProgress;
}

// 0. The live session — or, without one, the host chat — that owns this
//    process answers for itself. A feature closed since is back to none.
//    A lane worker that named none answers the feature it was dispatched for.
function ownFeatureAnswer(session, env, closed) {
  if (session && session.feature && !closed(session.feature)) {
    return { slug: session.feature, source: session.chat ? 'chat' : 'session', ambiguous: false, candidates: [] };
  }
  const lane = laneFeature(env);
  if (lane && !closed(lane)) {
    return { slug: lane, source: 'lane', ambiguous: false, candidates: [] };
  }
  return null;
}

// The features in progress no other session of this folder is on.
async function freeFeatures(targetDir, env, inProgress) {
  if (inProgress.length === 0) return [];
  const fronts = await otherActiveFronts(targetDir, { env }).catch(() => []);
  return inProgress.filter((slug) => !fronts.some((front) => front.feature === slug));
}

async function resolveActiveFeature(targetDir, { env = process.env } = {}) {
  const featuresContent = await readFileSafe(path.join(contextDir(targetDir), 'features.md'));
  const map = parseFeaturesMap(featuresContent);
  // A hand-written spelling (`awaiting-validation`) means the same status.
  const statusOf = (slug) => canonicalStatus(map.get(slug));
  const closed = (slug) => CLOSED_STATUSES.has(statusOf(slug));
  const inProgress = inProgressSlugs(map);
  const session = await readSessionFeature(targetDir, env).catch(() => null);
  const ownAnswer = ownFeatureAnswer(session, env, closed);
  if (ownAnswer) {
    if (statusOf(ownAnswer.slug) !== PARKED_STATUS) return ownAnswer;
    return { ...ownAnswer, ...parkedField(parkedFeature(ownAnswer.slug, await freeFeatures(targetDir, env, inProgress))) };
  }

  // A session that named no feature here — a chat, or a live session such as
  // a Play tab: the pulse and features.md are one per project, and a feature
  // another session of this folder is on is that session's front. Handing it
  // over is how one session dropped its own work to continue the other's — so
  // from every project source nothing held is guessed, and the holder is named.
  // Read once, and only when a project source names a feature at all.
  const pulse = await readProjectPulse(targetDir);
  const pulseSet = Boolean(pulse && pulse.exists && !isNone(pulse.active_feature));
  const pulseSlug = pulseSet ? normalizeSlug(pulse.active_feature) : '';
  if (pulseSlug && statusOf(pulseSlug) === PARKED_STATUS) return parkedPulseAnswer(targetDir, env, { pulseSlug, inProgress, session });
  const fronts = session && (pulseSet || inProgress.length > 0) ? await otherActiveFronts(targetDir, { env }).catch(() => []) : [];
  return projectFeatureAnswer({ pulseSlug, inProgress, fronts, session });
}

const ownSource = (session) => (session?.chat ? 'chat' : 'session');

// The last work here waits for the owner. Another feature in progress may be
// one the owner set aside: it is offered, never taken as the answer, and one
// another session is on is not even offered — also to a terminal with no chat.
async function parkedPulseAnswer(targetDir, env, { pulseSlug, inProgress, session }) {
  const free = await freeFeatures(targetDir, env, inProgress);
  const parked = parkedFeature(pulseSlug, free);
  if (inProgress.length > 0) return ambiguous(session ? ownSource(session) : 'pulse', free, null, parked);
  return { slug: '', source: 'none', ambiguous: false, candidates: [], ...parkedField(parked) };
}

// The answer from the project sources (pulse, then features.md) for a session
// that named no feature: a feature another session holds is never handed over.
function projectFeatureAnswer({ pulseSlug, inProgress, fronts, session }) {
  const holderOf = (slug) => fronts.find((front) => front.feature === slug) || null;
  const free = inProgress.filter((slug) => !holderOf(slug));
  const own = ownSource(session);
  // The pulse takes precedence over the registry's single-row fallback.
  const slug = pulseSlug || (inProgress.length === 1 ? inProgress[0] : '');
  const holder = holderOf(slug);

  if (holder) return ambiguous(own, free, holder);
  if (inProgress.length > 1) {
    // A neighbouring chat may hold A while the shared pulse points at B.
    // That pulse does not select B for a fresh conversation.
    const other = fronts.find((front) => inProgress.includes(front.feature));
    if (other || (session && !session.chat)) return ambiguous(own, free, other);
    if (!pulseSlug) return ambiguous('features.md', free, null);
  }

  const source = pulseSlug ? 'pulse' : slug ? 'features.md' : 'none';
  return { slug, source, ambiguous: false, candidates: [] };
}

const SUMMARY_GOAL_HEADINGS = ['Goal', 'Objetivo', 'Objective'];

/**
 * --with-summary: the routing-relevance inputs, pre-extracted — PRD H1 title,
 * first line under ## Goal/Objetivo/Objective, and which canonical artifacts
 * exist. The workflow-relevance gate compares "is this request the same work?"
 * against title+goal without opening the PRD; a malformed PRD yields nulls, and
 * a null title means "open the PRD" — never decide on a blank field.
 */
async function buildFeatureSummary(targetDir, slug) {
  const prdRel = `prd-${slug}.md`;
  const planRel = `implementation-plan-${slug}.md`;
  const qaRel = `qa-report-${slug}.md`;
  const prd = await readFileSafe(path.join(contextDir(targetDir), prdRel));
  let title = null;
  let goal = null;
  if (prd) {
    const h1 = prd.match(/^#\s+(.+?)\s*$/m);
    title = h1 ? h1[1].trim() : null;
    for (const heading of SUMMARY_GOAL_HEADINGS) {
      const re = new RegExp(`^##\\s+${heading}\\s*\\r?\\n+\\s*([^#\\s][^\\r\\n]*)`, 'm');
      const match = prd.match(re);
      if (match) { goal = match[1].trim(); break; }
    }
  }
  const existsRel = async (rel) => Boolean(await readFileSafe(path.join(contextDir(targetDir), rel)));
  return {
    title,
    goal,
    artifact_paths: {
      prd: prd ? `.aioson/context/${prdRel}` : null,
      implementation_plan: (await existsRel(planRel)) ? `.aioson/context/${planRel}` : null,
      qa_report: (await existsRel(qaRel)) ? `.aioson/context/${qaRel}` : null
    }
  };
}

async function runFeatureCurrent({ args = [], options = {}, logger = console } = {}) {
  const targetDir = args[0] || options.dir || '.';
  const resolved = await resolveActiveFeature(targetDir);
  const payload = { ok: true, ...resolved };

  if ((options['with-summary'] || options.withSummary) && resolved.slug) {
    payload.summary = await buildFeatureSummary(targetDir, resolved.slug);
  }

  if (!options.json) printFeatureCurrent(logger, resolved, payload.summary);
  return payload;
}

// Plain mode prints ONLY the slug so `$(aioson feature:current .)` is
// directly usable in shell substitution; ambiguous/none print nothing.
function printFeatureCurrent(logger, resolved, summary) {
  if (resolved.slug) logger.log(resolved.slug);
  warnHeldFront(logger, resolved);
  warnParked(logger, resolved);
  if (summary && resolved.slug) {
    if (summary.title) logger.log(`title: ${summary.title}`);
    if (summary.goal) logger.log(`goal: ${summary.goal}`);
  }
}

// stderr: stdout stays empty for `$(aioson feature:current .)`.
function warnHeldFront(logger, resolved) {
  const holder = resolved.held_by_other_chat || resolved.held_by_other_session;
  if (!holder || typeof logger.error !== 'function') return;
  const who = describeHolder({ kind: resolved.held_by_other_chat ? 'chat' : 'live', ...holder });
  const self = resolved.source === 'chat' ? 'chat' : 'session';
  logger.error(`${holder.feature} is the front of ${who} on this folder; this ${self} named none. Use the feature the user or kickoff named (--feature=<slug>); ask only when the request leaves it open.`);
}

// stderr, like the held front: the parked feature and how to reopen it.
function warnParked(logger, resolved) {
  const parked = resolved.awaiting_validation;
  if (!parked || typeof logger.error !== 'function') return;
  const others = parked.in_progress.length > 0 ? ` In progress: ${parked.in_progress.join(', ')}.` : '';
  logger.error(`${parked.feature} is awaiting the owner's validation. Reopen it with ${parked.resume}.${others}`);
}

module.exports = { runFeatureCurrent, resolveActiveFeature, isNone, laneFeature, describeHolder };
