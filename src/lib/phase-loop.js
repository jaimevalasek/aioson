'use strict';

/**
 * The phase loop of a plain terminal.
 *
 * Inside the Play, `phase:next` ends the conversation and the Play opens the
 * next phase in a new one. In a terminal nobody did: the policy dropped to
 * `suggest` and every phase ran in the same conversation, on top of the context
 * of all the earlier ones. This loop is that somebody, and it is a program, not
 * a supervising conversation: it starts one headless session per remaining
 * phase from its kickoff, reads in a ledger whether the session closed its
 * phase (`phase:next` writes it, after proving the boundary), starts the phase
 * again with the cause when it did not — a bounded number of times —, waits out
 * a usage limit, and stops at the QA handoff.
 *
 * The ledger is `.aioson/runtime/phase-loop/<slug>.jsonl`, local and
 * append-only: one line per phase end `phase:next` accepted or refused on its
 * proof. The dossier Agent Trail is the record that travels with the branch;
 * a phase closed in either one is closed.
 *
 * Beside it the loop keeps `<slug>.state.json` — what it is doing now, read by
 * `phase:run --status` from any conversation — and watches for `<slug>.stop`,
 * the request to end that another process can make without signals.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { DOSSIER_FILENAME, FEATURES_SUBDIR } = require('../dossier/store');
const { runThroughUsageLimit, usageLimitSettings } = require('../agent-execution/usage-limit');

const PHASE_LOOP_ENV = 'AIOSON_PHASE_LOOP';
const DEFAULT_MAX_REKICKS = 2;
const CAUSE_CHARS = 2000;
const BEAT_MS = 60000;
// The harnesses the loop can start without a person: the registered headless adapters.
const ADAPTERS = { agy: 'antigravity', antigravity: 'antigravity', claude: 'claude', codex: 'codex', cursor: 'cursor', grok: 'grok', kimi: 'kimi', opencode: 'opencode', qwen: 'qwen' };
const TRAIL_CLOSE = /^Phase (\d+) closed; next: /;
// What no new session fixes: the harness is missing, refused its arguments or is not signed in.
const FATAL_REASONS = new Set(['executable_not_found', 'unsupported_capability', 'unsupported_reasoning_effort', 'host_capability_missing', 'sandbox_mode_unsupported', 'sandbox_mode_unknown', 'invalid_arguments', 'invalid_model', 'auth']);

/** True inside a session the loop started: `phase:next` then answers to the loop. */
function insidePhaseLoop(env) {
  const value = String((env && env[PHASE_LOOP_ENV]) || '').trim().toLowerCase();
  return Boolean(value) && value !== '0' && value !== 'false';
}

function ledgerPath(targetDir, slug) {
  return path.join(targetDir, '.aioson', 'runtime', 'phase-loop', `${slug}.jsonl`);
}

const besideLedger = (targetDir, slug, suffix) => path.join(path.dirname(ledgerPath(targetDir, slug)), `${slug}.${suffix}`);

// A running loop rewrites its report this often; one older than LOOP_STALE_MS is of a loop that is gone,
// whatever process holds its pid now.
const LOOP_BEAT_MS = 20000;
const LOOP_STALE_MS = 90000;

/**
 * What the loop is doing now. Never throws: the loop does not depend on its own
 * report. `onlyIfAbsent` is for whoever starts the loop: its first word never
 * replaces what the loop itself already reported.
 */
async function writeLoopState(targetDir, slug, state, { onlyIfAbsent = false } = {}) {
  const file = besideLedger(targetDir, slug, 'state.json');
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ ...state, updated_at: new Date().toISOString() }), { encoding: 'utf8', flag: onlyIfAbsent ? 'wx' : 'w' });
  } catch { /* a report that cannot be written stops nothing */ }
}

const clearLoopState = (targetDir, slug) => fs.rm(besideLedger(targetDir, slug, 'state.json'), { force: true }).catch(() => {});

async function readLoopState(targetDir, slug) {
  const state = await fs.readFile(besideLedger(targetDir, slug, 'state.json'), 'utf8').then((raw) => JSON.parse(raw)).catch(() => null);
  return state && typeof state === 'object' ? state : null;
}

/** The stop request: any process writes it, the running loop ends its session and exits. */
const loopStop = {
  request: (targetDir, slug) => fs.writeFile(besideLedger(targetDir, slug, 'stop'), new Date().toISOString(), 'utf8'),
  requested: (targetDir, slug) => fs.access(besideLedger(targetDir, slug, 'stop')).then(() => true, () => false),
  clear: (targetDir, slug) => fs.rm(besideLedger(targetDir, slug, 'stop'), { force: true }).catch(() => {})
};

/** One line of the ledger. Never throws: the phase end it describes already happened. */
async function appendPhaseRecord(targetDir, slug, record, now = Date.now) {
  const file = ledgerPath(targetDir, slug);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${JSON.stringify({ at: new Date(now()).toISOString(), ...record })}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

async function readPhaseRecords(targetDir, slug) {
  let raw;
  try {
    raw = await fs.readFile(ledgerPath(targetDir, slug), 'utf8');
  } catch {
    return [];
  }
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    try {
      const record = JSON.parse(line);
      if (record && typeof record === 'object') records.push(record);
    } catch { /* a torn line is not a record */ }
  }
  return records;
}

async function trailClosedPhases(targetDir, slug) {
  const closed = [];
  for (const name of ['dossier-trail-archive.md', DOSSIER_FILENAME]) {
    const raw = await fs.readFile(path.join(targetDir, '.aioson', 'context', FEATURES_SUBDIR, slug, name), 'utf8').catch(() => '');
    for (const line of raw.split(/\r?\n/)) {
      const match = TRAIL_CLOSE.exec(line.replace(/^[-*\s]+/, ''));
      if (match) closed.push(String(Number(match[1])));
    }
  }
  return closed;
}

/** The phases `phase:next` already closed, from the ledger and the dossier trail. */
async function closedPhases(targetDir, slug) {
  const records = await readPhaseRecords(targetDir, slug);
  const fromLedger = records.filter((record) => record.ok === true).map((record) => String(Number(record.phase)));
  return new Set([...fromLedger, ...await trailClosedPhases(targetDir, slug)]);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Where the loop of a feature stands, from its own report, its process and the
 * closed phases: `running | completed | stopped | aborted | died | never_started`.
 * `died` is a report that says running for a process that is gone, or that
 * stopped beating.
 */
async function loopStatus(targetDir, slug, planIds, now = Date.now) {
  const [report, closed] = await Promise.all([readLoopState(targetDir, slug), closedPhases(targetDir, slug)]);
  const phases = { closed: planIds.filter((phase) => closed.has(phase)).map(Number), open: planIds.filter((phase) => !closed.has(phase)).map(Number) };
  if (!report) return { state: 'never_started', ...phases };
  const { status, ...facts } = report;
  if (status !== 'running') return { ...facts, state: status, ...phases };
  return { ...facts, state: stillRunning(report, now) ? 'running' : 'died', ...phases };
}

// A report that says running, still beats, and whose process is there.
const stillRunning = (report, now) => now() - Date.parse(report.updated_at) < LOOP_STALE_MS && Number.isInteger(report.pid) && alive(report.pid);

/**
 * What a conversation is told when it opens a feature a loop is implementing
 * right now: two writers on one phase is the collision the loop lock cannot see.
 * Null when no loop runs it, and inside the loop's own sessions.
 */
async function loopNotice(targetDir, slug, env = process.env, now = Date.now) {
  if (!slug || insidePhaseLoop(env)) return null;
  const report = await readLoopState(targetDir, slug);
  if (!report || report.status !== 'running' || !stillRunning(report, now)) return null;
  return {
    feature: slug,
    phase: report.phase,
    tool: report.tool,
    pid: report.pid,
    notice: `A phase loop is implementing ${slug} outside this conversation (phase ${report.phase}, ${report.tool}). Do not implement this feature here while it runs: tell the person so. See where it is with \`aioson phase:run . --feature=${slug} --status\`; end it with \`aioson phase:run . --feature=${slug} --halt\`.`
  };
}

/**
 * One loop per feature: two would write the same phase at once. Returns
 * `{ ok, release }`, or `{ ok: false, pid, path }` while another live loop
 * holds it. The file is created exclusively, so two loops started together
 * cannot both win; a lock whose process is gone is taken over.
 */
async function acquireLoopLock(targetDir, slug) {
  const file = path.join(path.dirname(ledgerPath(targetDir, slug)), `${slug}.lock`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await fs.writeFile(file, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { encoding: 'utf8', flag: 'wx' });
      return { ok: true, release: () => fs.rm(file, { force: true }).catch(() => {}) };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const held = await fs.readFile(file, 'utf8').then((raw) => JSON.parse(raw)).catch(() => null);
    if (held && Number.isInteger(held.pid) && held.pid !== process.pid && alive(held.pid)) break;
    await fs.rm(file, { force: true });
  }
  const holder = await fs.readFile(file, 'utf8').then((raw) => JSON.parse(raw)).catch(() => null);
  return { ok: false, pid: holder ? holder.pid : null, path: path.relative(targetDir, file).split(path.sep).join('/') };
}

const LOOP_TOOLS = Object.keys(ADAPTERS);

/** The command an agent runs to start the loop of a feature as its own process. */
const loopStartCommand = (feature, tool) => `aioson phase:run . --feature=${feature} --tool=${tool} --detach`;

/** The headless adapter of a harness, or null when the loop cannot start it by itself. */
function loopAdapter(tool) {
  const name = ADAPTERS[String(tool || '').toLowerCase()];
  return name ? require(`../agent-execution/adapters/${name}`) : null;
}

/** What one loop session is told: where to start, where to stop, and why it is running again. */
function loopPrompt({ kickoff, feature, phase, cause }) {
  const lines = [
    kickoff,
    '',
    `PHASE LOOP: this session implements phase ${phase} of ${feature} and nothing after it. Finish it as .aioson/docs/dev/phase-loop.md says and close it with \`aioson phase:next . --feature=${feature} --finished=${phase} --note="<decisions not on disk>" --json\`, then do what its \`directive\` says. The loop reads that close: a session that ends without it is started again.`
  ];
  if (cause) lines.push('', `This phase was started before and did not close: ${cause}`, 'Work in the existing files: check what is already done before writing anything.');
  return lines.join('\n');
}

function tail(text, chars = CAUSE_CHARS) {
  const value = String(text || '').trim();
  return value.length > chars ? `…${value.slice(-chars)}` : value;
}

/** Why a session left its phase open, from what the ledger and the process say. */
function describeCause(result, records) {
  const refused = [...records].reverse().find((record) => record.ok === false);
  if (refused) return `phase:next refused the phase end (${refused.reason}).${refused.block ? ` The end of the failing output:\n${tail(refused.block)}` : ''}`;
  if (result && result.ok) return 'the session ended without running phase:next.';
  const reason = (result && result.reason) || 'unknown';
  return `the session stopped before closing the phase (${reason}${result && result.error ? `: ${tail(result.error, 300)}` : ''}).`;
}

function usageLimitOfSession(result, tool, model) {
  return result && result.usage_limit ? { ...result.usage_limit, host: tool, model: model === 'configured-default' ? null : model } : null;
}

/**
 * One phase: sessions until `phase:next` records its close, or the re-kicks run
 * out. A usage limit is waited out and is not a re-kick.
 * Returns `{ closed, sessions, cause, aborted }`.
 */
async function runPhase({ phase, targetDir, feature, host, kickoffFor, startSession, signal, maxRekicks, log, settings, sleep, now }) {
  let cause = null;
  let sessions = 0;
  for (let kick = 1; ; kick += 1) {
    const seen = (await readPhaseRecords(targetDir, feature)).length;
    const mine = async () => (await readPhaseRecords(targetDir, feature)).slice(seen).filter((record) => String(Number(record.phase)) === phase);
    let closed = null;
    const result = await runThroughUsageLimit({
      run: async () => {
        sessions += 1;
        log({ type: 'session', phase, session: sessions, rekick: kick > 1 });
        const ended = await startSession({ phase, prompt_text: loopPrompt({ kickoff: kickoffFor(phase), feature, phase, cause }) });
        closed = (await mine()).find((record) => record.ok === true) || null;
        return ended;
      },
      limitOf: (ended) => (closed ? null : usageLimitOfSession(ended, host.tool, host.model)),
      signal, settings, sleep, now, beatMs: BEAT_MS,
      onWait: ({ sentence }) => log({ type: 'usage_limit', phase, message: sentence }),
      onGiveUp: (ended, sentence) => ({ ...ended, usage_limit_refused: sentence }),
      whenAborted: (ended) => ({ ...ended, aborted: true })
    });
    if (closed) return { closed, sessions, cause: null, aborted: false };
    if (result.aborted || (signal && signal.aborted)) return { closed: null, sessions, cause: 'the loop was stopped', aborted: true };
    cause = result.usage_limit_refused || describeCause(result, await mine());
    if (result.usage_limit_refused || FATAL_REASONS.has(result.reason) || kick > maxRekicks) return { closed: null, sessions, cause, aborted: false };
    log({ type: 'rekick', phase, cause, rekick: kick, of: maxRekicks });
  }
}

/**
 * Runs `phases` in order, one fresh session each, skipping a phase an earlier
 * session already closed. Stops at the first phase that does not close.
 * Returns `{ status: completed | stopped | aborted, phases, stopped_at, reason, next_stage }`.
 */
async function runPhaseLoop({
  targetDir, feature, phases, host, kickoffFor, startSession, signal = null, maxRekicks = DEFAULT_MAX_REKICKS,
  log = () => {}, settings = usageLimitSettings(), sleep, now
}) {
  const done = [];
  let nextStage = 'dev';
  for (const phase of phases) {
    if ((await closedPhases(targetDir, feature)).has(phase)) {
      done.push({ phase: Number(phase), closed: true, sessions: 0 });
      continue;
    }
    const outcome = await runPhase({ phase, targetDir, feature, host, kickoffFor, startSession, signal, maxRekicks, log, settings, sleep, now });
    done.push({ phase: Number(phase), closed: Boolean(outcome.closed), sessions: outcome.sessions });
    if (!outcome.closed) return { status: outcome.aborted ? 'aborted' : 'stopped', phases: done, stopped_at: Number(phase), reason: outcome.cause, next_stage: 'dev' };
    nextStage = outcome.closed.next_stage || nextStage;
    log({ type: 'closed', phase, next_phase: outcome.closed.next_phase ?? null, next_stage: nextStage, proof: outcome.closed.proof || null });
  }
  return { status: 'completed', phases: done, stopped_at: null, reason: null, next_stage: nextStage };
}

module.exports = {
  PHASE_LOOP_ENV,
  DEFAULT_MAX_REKICKS,
  insidePhaseLoop,
  appendPhaseRecord,
  readPhaseRecords,
  closedPhases,
  LOOP_BEAT_MS,
  writeLoopState,
  clearLoopState,
  loopStop,
  loopStatus,
  loopNotice,
  acquireLoopLock,
  LOOP_TOOLS,
  loopStartCommand,
  loopAdapter,
  loopPrompt,
  runPhaseLoop
};
