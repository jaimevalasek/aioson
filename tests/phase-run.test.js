'use strict';

/**
 * phase:run is the phase loop of a plain terminal. Inside the Play each phase
 * starts in a new conversation; in a terminal every phase used to run on top of
 * the earlier ones, because nobody reopened the harness. The loop does, as a
 * program: one headless session per open phase, a ledger line from `phase:next`
 * as the only proof that a phase closed, the phase started again with the cause
 * when it did not, a usage limit waited out, and a stop at the QA handoff.
 *
 * The harness is a function here (`loop.startSession`): what it does inside a
 * session is what an agent would, through the real `phase:next`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runPhaseRun } = require('../src/commands/phase-run');
const { runPhaseNext, resolvePhaseRestartPolicy } = require('../src/commands/phase-next');
const { PHASE_LOOP_ENV, appendPhaseRecord, readPhaseRecords, closedPhases, runPhaseLoop, loopAdapter } = require('../src/lib/phase-loop');

const SLUG = 'billing';
const PLAN = [
  '---', 'feature: billing', '---', '', '# Implementation Plan — billing', '',
  '## Phase 1 — CSV export', '', 'Deliver AC-1.', '',
  '## Phase 3 — Filters', '', 'Deliver AC-2.', '',
  '## Phase 5 — Schedule', '', 'Deliver AC-3.', ''
].join('\n');
const QUICK = { maxWaitMs: 2000, unknownWaitMs: 5, bufferMs: 0, maxWaits: 3 };
const CHAT_IDS = ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'OPENCODE_PID', 'ANTIGRAVITY_CONVERSATION_ID'];

function makeProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-phase-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const context = path.join(dir, '.aioson', 'context');
  fs.mkdirSync(context, { recursive: true });
  fs.writeFileSync(path.join(dir, '.aioson', 'config.md'), '# project\n');
  fs.writeFileSync(path.join(context, `implementation-plan-${SLUG}.md`), PLAN);
  fs.writeFileSync(path.join(context, `prd-${SLUG}.md`), '# PRD — billing\n\n## Problem\n\nExport invoices.\n');
  fs.writeFileSync(path.join(context, 'project.context.md'), '---\nproject_name: "demo"\nclassification: "SMALL"\nphase_restart: off\n---\n\n# Project Context\n');
  fs.mkdirSync(path.join(dir, '.claude', 'commands', 'aioson', 'agent'), { recursive: true });
  for (const id of ['dev', 'qa']) fs.writeFileSync(path.join(dir, '.claude', 'commands', 'aioson', 'agent', `${id}.md`), 'stub\n');
  return dir;
}

// What an agent does at the end of its phase, inside a session the loop started.
function closePhase(dir, phase, env = {}) {
  const base = { ...process.env, AIOSON_PHASE_PROOF_BUDGET_MS: '0' };
  // A suite run from inside a harness or the Play inherits their session ids.
  for (const name of ['AIOSON_LIVE_SESSION_KEY', 'AIOSON_LIVE_SESSION', 'AIOSON_PLAY', ...CHAT_IDS]) delete base[name];
  return runPhaseNext({ args: [dir], options: { feature: SLUG, finished: String(phase), note: 'none', json: true }, env: { ...base, ...env } });
}

function collect() {
  const out = [];
  const err = [];
  return { out, err, logger: { log: (line) => out.push(line), error: (line) => err.push(line) } };
}

// A harness whose sessions do what `script(phase, session)` says; the default closes the phase.
function harness(dir, script = () => 'close') {
  const sessions = [];
  const startSession = async ({ phase, prompt_text }) => {
    const entry = { phase, prompt: prompt_text, marker: process.env[PHASE_LOOP_ENV] };
    sessions.push(entry);
    const act = await script(phase, sessions.filter((item) => item.phase === phase).length, entry);
    if (act === 'close') entry.closed = await closePhase(dir, phase, { [PHASE_LOOP_ENV]: '1' });
    return act && typeof act === 'object' ? act : { ok: true, code: 0 };
  };
  return { sessions, startSession };
}

const run = (dir, fake, options = {}, seen = collect()) => runPhaseRun({
  args: [dir], options: { feature: SLUG, ...options }, logger: seen.logger, loop: { startSession: fake.startSession, settings: QUICK }
});

test('each open phase runs in its own session, from its kickoff, and the loop stops at the QA handoff', async (t) => {
  const dir = makeProject(t);
  const fake = harness(dir);
  const seen = collect();
  const result = await run(dir, fake, {}, seen);

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([result.status, result.next_stage, result.tool], ['completed', 'qa', 'claude']);
  assert.deepEqual(result.phases, [{ phase: 1, closed: true, sessions: 1 }, { phase: 3, closed: true, sessions: 1 }, { phase: 5, closed: true, sessions: 1 }]);
  assert.deepEqual(fake.sessions.map((session) => [session.phase, session.marker]), [['1', '1'], ['3', '1'], ['5', '1']]);
  assert.equal(process.env[PHASE_LOOP_ENV], undefined, 'the marker does not outlive the loop');

  const first = fake.sessions[0].prompt;
  assert.match(first, /^Read \.aioson\/agents\/dev\.md and execute @dev\. Continue feature billing at phase 1\. Run `aioson dev:resume-data \. --feature=billing --phase=1 --capsule --resume`/, 'a headless session gets the plain lead, never a slash command');
  assert.match(first, /PHASE LOOP: this session implements phase 1 of billing and nothing after it\./);
  assert.match(first, /aioson phase:next \. --feature=billing --finished=1 --note="<decisions not on disk>" --json/);
  assert.doesNotMatch(first, /did not close/);

  // Inside a loop session phase:next answers to the loop, whatever the project says for conversations.
  const middle = fake.sessions[0].closed;
  assert.deepEqual([middle.policy, middle.policy_source, middle.event], ['auto', 'loop', null]);
  assert.equal(middle.directive, 'Phase 1 is done; the phase loop continues with phase 3 in a new session. End your reply now with that one sentence and do no further work in this conversation.');
  assert.equal(fake.sessions[2].closed.directive, 'Phase 5 was the last one and the phase loop ends at the QA handoff: do not start QA in this conversation. Say DEV is complete and end your reply; the loop shows how to start QA.');

  assert.equal(seen.out[1], '▶ phase 1 — session 1');
  assert.equal(seen.out[2], '✔ phase 1 closed (proof: off) → next: phase 3');
  assert.equal(seen.out.at(-2), '✔ phase 5 closed (proof: off) → next: QA');
  assert.equal(seen.out.at(-1), `DEV phases complete. Start QA in a new session: ${result.kickoff}`);
  assert.match(result.kickoff, /^\/aioson:agent:qa Verify feature billing in this new session/, 'the person starts QA with the harness\'s own activation');
  assert.deepEqual([...await closedPhases(dir, SLUG)].sort(), ['1', '3', '5']);
});

test('outside a loop session the same project keeps its own policy', async (t) => {
  const dir = makeProject(t);
  assert.deepEqual(await resolvePhaseRestartPolicy(dir, {}), { policy: 'off', source: 'project', warning: null });
  assert.deepEqual(await resolvePhaseRestartPolicy(dir, { [PHASE_LOOP_ENV]: '1' }), { policy: 'auto', source: 'loop', warning: null });
  assert.equal((await resolvePhaseRestartPolicy(dir, { [PHASE_LOOP_ENV]: '0' })).source, 'project');
  const closed = await closePhase(dir, 1);
  assert.deepEqual([closed.policy, closed.policy_source], ['off', 'project']);
  assert.deepEqual((await readPhaseRecords(dir, SLUG)).map((record) => [record.phase, record.ok, record.next_phase, record.next_stage]), [[1, true, 3, 'dev']], 'a phase closed in a conversation is in the ledger too');
});

test('a session that ends with its phase open is started again with the cause, and only that phase', async (t) => {
  const dir = makeProject(t);
  const fake = harness(dir, (phase, session) => (phase === '3' && session === 1 ? 'leave' : 'close'));
  const seen = collect();
  const result = await run(dir, fake, {}, seen);

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.phases[1], { phase: 3, closed: true, sessions: 2 });
  assert.deepEqual(fake.sessions.map((session) => session.phase), ['1', '3', '3', '5']);
  assert.match(fake.sessions[2].prompt, /This phase was started before and did not close: the session ended without running phase:next\.\nWork in the existing files: check what is already done before writing anything\.$/);
  assert.ok(seen.out.includes('✖ phase 3 is still open: the session ended without running phase:next. Starting it again (1 of 2).'));
  assert.ok(seen.out.includes('▶ phase 3 — session 2 (started again)'));
});

test('the cause of a refused phase end is the end of the failing output', async (t) => {
  const dir = makeProject(t);
  const fake = harness(dir, (phase, session) => {
    if (session > 1) return 'close';
    return appendPhaseRecord(dir, SLUG, { phase: 1, ok: false, reason: 'phase_checks_failed', block: 'not ok 3 - exports the total\nAssertionError: 10 !== 12' }).then(() => 'leave');
  });
  const result = await run(dir, fake, { to: '1' });
  assert.equal(result.status, 'completed');
  assert.equal(result.next_stage, 'dev', 'a selection that ends before the last phase hands nothing to QA');
  assert.equal(result.kickoff, null);

  // The selection is done, the plan is not: nothing is handed to QA.
  const seen = collect();
  const again = await run(dir, harness(dir), { to: '1' }, seen);
  assert.deepEqual([again.ok, again.status, again.kickoff], [true, 'nothing_to_run', null]);
  assert.deepEqual(seen.out, ['phase:run — billing: no open phase in the selection; still open: 3, 5.']);
  assert.match(fake.sessions[1].prompt, /did not close: phase:next refused the phase end \(phase_checks_failed\)\. The end of the failing output:\nnot ok 3 - exports the total\nAssertionError: 10 !== 12\n/);
});

test('a phase that never closes stops the loop after the re-kicks, and the later phases are not started', async (t) => {
  const dir = makeProject(t);
  const fake = harness(dir, (phase) => (phase === '1' ? 'close' : { ok: false, code: 1, reason: 'crash', error: 'Segmentation fault' }));
  const seen = collect();
  const result = await run(dir, fake, { 'max-rekicks': '1' }, seen);

  assert.deepEqual([result.ok, result.status, result.stopped_at, result.kickoff], [false, 'stopped', 3, null]);
  assert.equal(result.reason, 'the session stopped before closing the phase (crash: Segmentation fault).');
  assert.deepEqual(fake.sessions.map((session) => session.phase), ['1', '3', '3']);
  assert.deepEqual(seen.out.slice(-2), ['Phase 3 did not close: the session stopped before closing the phase (crash: Segmentation fault).', 'Fix the cause and run the same command: it continues from this phase.']);

  // Running the same command continues from the open phase.
  const again = harness(dir);
  const resumed = await run(dir, again);
  assert.equal(resumed.status, 'completed');
  assert.deepEqual(again.sessions.map((session) => session.phase), ['3', '5']);
});

test('a harness that is missing or not signed in stops at once: no new session fixes it', async (t) => {
  const dir = makeProject(t);
  const fake = harness(dir, () => ({ ok: false, reason: 'executable_not_found', error: 'claude was not found on PATH' }));
  const result = await run(dir, fake);
  assert.deepEqual([result.status, result.stopped_at, fake.sessions.length], ['stopped', 1, 1]);
  assert.match(result.reason, /executable_not_found: claude was not found on PATH/);
});

test('a usage limit is waited out and is not a re-kick', async (t) => {
  const dir = makeProject(t);
  const fake = harness(dir, (phase, session) => (phase === '1' && session === 1
    ? { ok: false, reason: 'capacity', usage_limit: { resets_at: null, source: null, notice: 'usage limit reached' } }
    : 'close'));
  const seen = collect();
  const result = await run(dir, fake, { to: '1', 'max-rekicks': '0' }, seen);

  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(result.phases, [{ phase: 1, closed: true, sessions: 2 }]);
  assert.ok(seen.out.some((line) => /^… phase 1: claude reported its usage limit \(gave no reset time\); waiting 1 min, until /.test(line)), seen.out.join('\n'));
  assert.equal(seen.out.some((line) => line.startsWith('✖')), false);
  assert.doesNotMatch(fake.sessions[1].prompt, /did not close/, 'the phase was not started "again": it never ran');
});

test('a reset the loop does not wait for stops it with that sentence', async (t) => {
  const dir = makeProject(t);
  const weekly = { resets_at: new Date(Date.now() + 3 * 86400000).toISOString(), source: 'clock', notice: 'weekly limit' };
  const fake = harness(dir, () => ({ ok: false, reason: 'capacity', usage_limit: weekly }));
  const result = await run(dir, fake);
  assert.deepEqual([result.status, result.stopped_at, fake.sessions.length], ['stopped', 1, 1]);
  assert.match(result.reason, /^claude reported its usage limit \(resets at .*\); not waiting: that is 72 h.* away, more than the engine waits\./);
});

test('a phase an earlier session already closed is never started', async (t) => {
  const dir = makeProject(t);
  await closePhase(dir, 1);
  // A session that ignores its directive and closes the next phase too.
  const fake = harness(dir, (phase, session, entry) => {
    if (phase !== '3') return 'close';
    return closePhase(dir, 3, { [PHASE_LOOP_ENV]: '1' }).then(() => closePhase(dir, 5, { [PHASE_LOOP_ENV]: '1' })).then(() => { entry.both = true; return 'leave'; });
  });
  const result = await run(dir, fake);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.selected, [3, 5]);
  assert.deepEqual(fake.sessions.map((session) => session.phase), ['3']);
  assert.deepEqual(result.phases, [{ phase: 3, closed: true, sessions: 1 }, { phase: 5, closed: true, sessions: 0 }]);
  assert.equal(result.next_stage, 'qa');

  const quiet = collect();
  const nothing = await run(dir, harness(dir), {}, quiet);
  assert.deepEqual([nothing.ok, nothing.status], [true, 'nothing_to_run']);
  assert.equal(quiet.out[0], `phase:run — billing: every phase is closed. Start QA in a new session: ${nothing.kickoff}`);
  assert.match(nothing.kickoff, /^\/aioson:agent:qa /);
});

test('--dry-run starts nothing, and a call the loop cannot honor is refused in words', async (t) => {
  const dir = makeProject(t);
  const fake = harness(dir);
  const seen = collect();
  const dry = await run(dir, fake, { 'dry-run': true, from: '3' }, seen);
  assert.deepEqual([dry.status, dry.selected, fake.sessions.length], ['dry_run', [3, 5], 0]);
  assert.match(seen.out[0], /^phase:run — billing: would run phase\(s\) 3, 5 with claude, one new session each\.\n\nFirst prompt:\nRead \.aioson\/agents\/dev\.md/);
  assert.match(dry.prompt, /--finished=3 /);

  const refusal = async (options) => {
    const log = collect();
    const result = await run(dir, fake, options, log);
    return [result.ok, result.reason, log.err[0]];
  };
  assert.deepEqual((await refusal({ feature: '' })).slice(0, 2), [false, 'missing_feature']);
  assert.deepEqual(await refusal({ feature: 'Not A Slug' }), [false, 'invalid_feature', 'Not a feature slug: Not A Slug.']);
  assert.deepEqual((await refusal({ feature: 'absent' })).slice(0, 2), [false, 'plan_not_found']);
  assert.deepEqual(await refusal({ from: '2' }), [false, 'invalid_from', '--from=<n> must be a phase of the plan. Phases: 1, 3, 5.']);
  const muse = await refusal({ tool: 'muse' });
  assert.equal(muse[1], 'no_headless_adapter');
  assert.match(muse[2], /^muse cannot be started by the loop: no headless adapter is registered for it\./);
  assert.deepEqual(await refusal({ tool: 'nope' }), [false, 'unknown_tool', 'Unknown harness: nope. The loop starts: agy, antigravity, claude, codex, cursor, grok, kimi, opencode, qwen.']);
  assert.equal(fake.sessions.length, 0);
  assert.equal(loopAdapter('agy'), loopAdapter('antigravity'));
  assert.equal(typeof loopAdapter('codex').execute, 'function');
});

test('one loop per feature, and a stopped loop reports where it stopped', async (t) => {
  const dir = makeProject(t);
  const lock = path.join(dir, '.aioson', 'runtime', 'phase-loop', `${SLUG}.lock`);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: new Date().toISOString() }));
  const seen = collect();
  const second = await run(dir, harness(dir), {}, seen);
  assert.deepEqual([second.ok, second.reason, second.pid], [false, 'loop_already_running', process.ppid]);
  assert.equal(seen.err[0], `Another phase:run (pid ${process.ppid}) is running billing: two loops would write the same phase. If that process is not a phase:run, delete .aioson/runtime/phase-loop/billing.lock.`);
  assert.equal(JSON.parse(fs.readFileSync(lock, 'utf8')).pid, process.ppid, 'a refused loop leaves the holder\'s lock alone');

  // A lock whose process is gone is not a loop.
  fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: new Date().toISOString() }));
  const controller = new AbortController();
  const stopped = await runPhaseLoop({
    targetDir: dir, feature: SLUG, phases: ['1', '3'], host: { tool: 'claude', model: 'configured-default' }, kickoffFor: (phase) => `kickoff ${phase}`, signal: controller.signal, settings: QUICK,
    startSession: async () => { controller.abort(); return { ok: false, reason: 'aborted', error: 'execution aborted' }; }
  });
  assert.deepEqual([stopped.status, stopped.stopped_at, stopped.reason], ['aborted', 1, 'the loop was stopped']);
  const free = await run(dir, harness(dir), { to: '1' });
  assert.equal(free.status, 'completed');
  assert.equal(fs.existsSync(lock), false, 'the lock is released when the loop ends');
});

test('in a plain terminal the phase end names the loop command, for the harness of that conversation', async (t) => {
  const dir = makeProject(t);
  const contextFile = path.join(dir, '.aioson', 'context', 'project.context.md');
  fs.writeFileSync(contextFile, fs.readFileSync(contextFile, 'utf8').replace('phase_restart: off\n', ''));

  const first = await closePhase(dir, 1);
  assert.deepEqual([first.policy, first.policy_source], ['suggest', 'default']);
  assert.equal(first.directive, `Continue with phase 3 in this conversation. Tell the person once how to run it in a new session instead — every remaining phase unattended, from a terminal, after stopping this conversation: aioson phase:run . --feature=billing --tool=claude — or only the next one, by pasting this: ${first.kickoff}`);

  const inCodex = await closePhase(dir, 3, { CODEX_THREAD_ID: 'thread-1' });
  assert.match(inCodex.directive, /after stopping this conversation: aioson phase:run \. --feature=billing --tool=codex — or only the next one/, 'the harness is the one the conversation runs in');

  const last = await closePhase(dir, 5);
  assert.equal(last.next_stage, 'qa');
  assert.doesNotMatch(last.directive, /phase:run/, 'after the last phase nothing is left to loop over');
});

test('the session the loop starts is the harness itself: unattended, in the project folder, with the loop marker', async (t) => {
  const dir = makeProject(t);
  const calls = [];
  const adapter = {
    execute: async (input) => {
      calls.push({ ...input, marker: process.env[PHASE_LOOP_ENV] });
      await closePhase(dir, input.prompt_text.match(/implements phase (\d+) of/)[1], { [PHASE_LOOP_ENV]: '1' });
      return { ok: true, code: 0 };
    }
  };
  const result = await runPhaseRun({
    args: [dir], options: { feature: SLUG, tool: 'codex', model: 'gpt-x', effort: 'high', timeout: '45', to: '3', json: true }, logger: collect().logger, loop: { adapter, settings: QUICK }
  });
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual([result.tool, result.model, result.selected], ['codex', 'gpt-x', [1, 3]]);
  assert.equal(calls.length, 2);
  const [call] = calls;
  assert.deepEqual(
    [call.mode, call.model, call.reasoning_effort, call.cwd, call.sandbox_mode, call.feature, call.timeout, call.marker],
    ['external', 'gpt-x', 'high', dir, 'workspace-write', SLUG, 45 * 60000, '1']
  );
  assert.match(call.prompt_text, /^Read AGENTS\.md and execute @dev using \.aioson\/agents\/dev\.md\. Continue feature billing at phase 1\./, 'the activation is the one of the harness that runs');
  assert.equal(call.onStdout, undefined, '--json keeps the harness output off the terminal');
  assert.equal(typeof call.signal.aborted, 'boolean');
});

test('a real session process inherits the loop marker: its own phase:next answers to the loop', async (t) => {
  const dir = makeProject(t);
  const { createAdapter } = require('../src/agent-execution/adapters/base');
  const cli = path.join(__dirname, '..', 'bin', 'aioson.js');
  // A stand-in harness: reads its prompt, closes the phase it was given through the CLI, keeps what the CLI answered.
  const script = [
    'const fs = require("node:fs");',
    'const { spawnSync } = require("node:child_process");',
    'const prompt = fs.readFileSync(0, "utf8");',
    'const phase = /implements phase (\\d+) of/.exec(prompt)[1];',
    `const run = spawnSync(process.execPath, [${JSON.stringify(cli)}, "phase:next", ".", "--feature=${SLUG}", "--finished=" + phase, "--note=none", "--json"], { encoding: "utf8", env: { ...process.env, AIOSON_PHASE_PROOF_BUDGET_MS: "0" } });`,
    'fs.appendFileSync("sessions.jsonl", run.stdout.trim().replace(/\\s*\\n\\s*/g, " ") + "\\n");'
  ].join('\n');
  const adapter = createAdapter('claude', () => ({ args: ['-e', script], stdin: true }));
  adapter.probe = () => ({ external_process: true, executable: process.execPath, source: 'test' });

  const result = await runPhaseRun({ args: [dir], options: { feature: SLUG, json: true }, logger: collect().logger, loop: { adapter, settings: QUICK } });
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.deepEqual(result.phases.map((phase) => [phase.phase, phase.closed, phase.sessions]), [[1, true, 1], [3, true, 1], [5, true, 1]]);
  const answers = fs.readFileSync(path.join(dir, 'sessions.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(answers.map((answer) => [answer.finished, answer.policy, answer.policy_source]), [[1, 'auto', 'loop'], [3, 'auto', 'loop'], [5, 'auto', 'loop']]);
  assert.match(answers[2].directive, /the phase loop ends at the QA handoff/);
});
