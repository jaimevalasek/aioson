'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { buildDevResumeData, listOpenDevThreads, OPEN_THREAD_WINDOW_DAYS } = require('../lib/dev-resume');
const { readSessionFeature, bindSessionFeature } = require('../lib/session-feature');
const { buildPhaseCapsule, openObservations } = require('../lib/phase-capsule');
const { contextDir, parseFeaturesMap, readFeatureArtifactSafe, readFileSafe } = require('../preflight-engine');
const { isValidSlug } = require('../dossier/schema');
const { writeAtomically } = require('../lib/feature-registry-storage');
const { canonicalStatus } = require('../lib/feature-registry');
const { loopNotice } = require('../lib/phase-loop');

/**
 * aioson dev:resume-data .
 *
 * Returns JSON that @dev consumes when starting a new chat to know which
 * feature is in progress, what the active phase is, which artifacts were
 * already consumed, and where the code map / plan currently live.
 *
 * Returns ok=true with data=null when there is no in-progress feature.
 * Always machine-readable: omitting --json defaults to pretty JSON output.
 *
 * With --feature=<slug> --phase=<n> --capsule [--resume] [--base=<ref>] [--out=<file>] it
 * compiles the phase capsule instead: printed, or in the --json payload, and
 * written to the project only when --out names a file. --resume binds the
 * current session after validating the requested phase of a live plan.
 */
function isInsideFolder(folder, file) {
  const rel = path.relative(folder, file);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

// Resolve missing leaves against their existing parent, including directory
// links. A dangling link cannot prove where an eventual write would land.
async function locationOnDisk(file) {
  try {
    return await fs.realpath(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const present = await fs.lstat(file).then(() => true, (failure) => {
      if (failure.code !== 'ENOENT') throw failure;
      return false;
    });
    if (present) return null;
    const parent = path.dirname(file);
    if (parent === file) throw error;
    const realParent = await locationOnDisk(parent);
    return realParent ? path.join(realParent, path.basename(file)) : null;
  }
}

// A flag with no value parses as `true`, and that is no value here.
function optionText(value) {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
}

// The capsule is compiled from these folders and never replaces what is in them.
async function writeCapsule(targetDir, target, text) {
  const file = path.resolve(targetDir, target);
  const sources = ['context', 'briefings'].map((folder) => path.resolve(targetDir, '.aioson', folder));
  if (sources.some((folder) => isInsideFolder(folder, file))) return null;
  const realSources = await Promise.all(sources.map(locationOnDisk));
  const realFile = await locationOnDisk(file);
  if (!realFile || realSources.some((folder) => !folder || isInsideFolder(folder, realFile))) return null;
  await fs.mkdir(path.dirname(file), { recursive: true });
  // Replacing the output also leaves a hard-linked source inode untouched.
  await writeAtomically(file, text);
  return path.relative(targetDir, file).split(path.sep).join('/');
}

function printCapsule(logger, capsule, out, binding) {
  if (!out) logger.log(capsule.capsule);
  const { capsule: size, plan_and_prd: sources, percent_of_sources: percent } = capsule.bytes;
  logger.log(`${out ? `Capsule written to ${out}: ` : 'Capsule: '}${size} bytes, against ${sources} bytes of plan plus PRD (${percent}%).`);
  if (capsule.acs.missing.length > 0) logger.error(`No PRD row found for: ${capsule.acs.missing.join(', ')}.`);
  if (binding) logger.log(binding.bound
    ? `This session is continuing ${binding.feature}, phase ${capsule.phase}.`
    : 'This shell has no chat identity. Keep passing the requested feature explicitly.');
}

// The statuses DEV keeps working in: QA sent the feature back (qa_failed) or
// could not finish it (qa_blocked) — feature:close counts both as open work.
// Read through the registry's aliases (`in-progress`, `active`…).
const RESUMABLE_STATUSES = new Set(['in_progress', 'qa_failed', 'qa_blocked']);

// A plain inspection may read an archived plan. A handoff needs the live plan.
async function loadCapsulePlan(targetDir, slug, resuming) {
  const name = `implementation-plan-${slug}.md`;
  const ctx = contextDir(targetDir);
  if (resuming) {
    const statuses = parseFeaturesMap(await readFileSafe(path.join(ctx, 'features.md')));
    const status = statuses.get(slug);
    if (status && !RESUMABLE_STATUSES.has(canonicalStatus(status))) {
      return { reason: 'feature_inactive', message: `Cannot resume ${slug} while its status is ${status}.` };
    }
  }
  const plan = resuming ? await readFileSafe(path.join(ctx, name)) : await readFeatureArtifactSafe(targetDir, slug, name);
  return plan ? { plan } : { reason: 'plan_not_found', message: `No implementation plan for ${slug}.` };
}

async function compileRequestedCapsule(targetDir, slug, options, refuse) {
  const phase = optionText(options.phase);
  if (!slug) return refuse('missing_feature', '--feature=<slug> is required with --capsule.');
  if (!isValidSlug(slug)) return refuse('invalid_feature', `Not a feature slug: ${slug}`);
  if (!/^\d+$/.test(phase)) return refuse('missing_phase', '--phase=<n> is required with --capsule.');

  const { plan, reason, message } = await loadCapsulePlan(targetDir, slug, options.resume === true);
  if (!plan) return refuse(reason, message);
  const prd = await readFeatureArtifactSafe(targetDir, slug, `prd-${slug}.md`);
  const observations = await openObservations(targetDir, slug);
  const capsule = buildPhaseCapsule({
    targetDir,
    slug,
    phaseId: phase,
    plan,
    prd: prd || '',
    observations,
    base: optionText(options.base)
  });
  if (!capsule.ok) return refuse(capsule.reason, `Phase ${phase} is not in the plan. Phases: ${capsule.phases.join(', ') || 'none'}.`, { phases: capsule.phases });
  return capsule;
}

async function runPhaseCapsule({ targetDir, options, logger, env }) {
  const slug = optionText(options.feature);
  const target = optionText(options.out);
  const refuse = (reason, message, extra = {}) => {
    if (!options.json && logger) logger.error(message);
    return { ok: false, reason, ...extra };
  };
  const capsule = await compileRequestedCapsule(targetDir, slug, options, refuse);
  if (!capsule.ok) return capsule;
  const out = target ? await writeCapsule(targetDir, target, capsule.capsule) : null;
  if (target && !out) return refuse('out_inside_sources', `--out would write among the plan and the PRD it reads (${target}). Name a file elsewhere.`);
  // A phase kickoff explicitly resumes work. Inspecting or exporting the
  // same capsule stays read-only with respect to the session's feature.
  let binding;
  if (options.resume === true) {
    binding = await bindSessionFeature(targetDir, slug, { source: 'dev:resume-data' });
    if (!binding.bound && binding.reason !== 'no_live_session') {
      return refuse('session_binding_failed', `Could not record the phase handoff for ${slug} in this session.`);
    }
  }
  const loop = await loopNotice(targetDir, slug, env);
  const result = { ...capsule, out, ...(binding && { binding: { bound: binding.bound, feature: binding.feature || null } }), ...(loop && { phase_loop: loop }) };
  if (!options.json && logger) {
    if (loop) logger.error(loop.notice);
    printCapsule(logger, capsule, out, binding);
  }
  return result;
}

// A chat that names no feature and shares its folder with another one: the
// resume it would take is only whichever chat wrote last. `dev-state.md` at the
// project level and the last handoff are one per project, so the answer must
// not be guessed from them — the chat is told which threads are open and asks.
async function resolveResumeAmbiguity(targetDir, requestedFeature) {
  if (requestedFeature) return null;
  const session = await readSessionFeature(path.resolve(targetDir)).catch(() => null);
  if (session && session.feature) return null;
  const live = (await listOpenDevThreads(targetDir).catch(() => [])).filter((thread) => !thread.stale);
  if (live.length < 2) return null;
  return {
    ambiguous: true,
    open_threads: live,
    note: `${live.length} dev threads were written in this folder within ${OPEN_THREAD_WINDOW_DAYS} days and this chat names none: ask which one it continues before editing. The newest is only the last chat to write, not necessarily this one. Name it with --feature=<slug>; two chats at once each need their own session or worktree (.aioson/docs/dev/parallel-sessions.md).`
  };
}

function printAmbiguity(logger, ambiguity) {
  logger.log(`Open dev threads (${ambiguity.open_threads.length}) — ${ambiguity.note}`);
  for (const thread of ambiguity.open_threads) {
    const where = thread.phase ? `phase ${thread.phase}` : 'no phase';
    logger.log(`  - ${thread.feature} (${thread.kind}) ${where}, ${thread.last_updated || 'undated'}: ${thread.next_step || 'no next step recorded'}`);
  }
}

async function runDevResumeData({ args = [], options = {}, logger, env = process.env } = {}) {
  const targetDir = args[0] || '.';
  if (options.capsule) return runPhaseCapsule({ targetDir, options, logger, env });
  const requestedFeature = optionText(options.feature) || null;
  const data = await buildDevResumeData(targetDir, { feature: requestedFeature });
  const ambiguity = await resolveResumeAmbiguity(targetDir, requestedFeature);
  // A loop implementing this feature right now: the conversation is told before its first edit.
  const loop = await loopNotice(targetDir, data ? data.feature_slug : requestedFeature, env);
  const slug = data ? data.feature_slug : requestedFeature;
  const correction = slug ? await require('./correction-lanes').openCorrectionLines(path.resolve(targetDir), slug).catch(() => []) : [];
  const extra = { ...(ambiguity || {}), ...(loop && { phase_loop: loop }), ...(correction.length && { correction }) };

  if (options.json || !logger) {
    return { ok: true, data, ...extra };
  }

  if (data === null) {
    logger.log('No in-progress feature detected — cold start.');
    if (ambiguity) printAmbiguity(logger, ambiguity);
    return { ok: true, data: null, ...extra };
  }

  // Without --json the output stays one JSON document: the ambiguity and the loop notice ride in it.
  logger.log(JSON.stringify({ ...data, ...extra }, null, 2));
  return { ok: true, data, ...extra };
}

module.exports = { runDevResumeData, RESUMABLE_STATUSES };
