'use strict';

/**
 * A subscription host that stops because its usage window is spent used to be
 * read as a crash: the unit burned a correction round or paused an unattended
 * run, and nothing said when the same command would work again. These tests
 * hold the three steps that replace that reading: the host's last words are
 * recognized (and nothing else is), the reset moment is read from them, and
 * the wait is bounded, visible and cancellable.
 *
 * The notices are the wordings the hosts are reported to print; a host that
 * rewords one falls back to the wait with no reset time, never to a wrong one.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  detectUsageLimit,
  usageLimitAtExit,
  usageLimitSettings,
  planUsageLimitWait,
  runThroughUsageLimit,
  describeUsageLimit,
  sleepWithSignal
} = require('../src/agent-execution/usage-limit');

const { createAdapter } = require('../src/agent-execution/adapters/base');
const { executeWithCapacityPolicy } = require('../src/agent-execution/dispatcher');
const { defaults } = require('../src/agent-execution/manifest');

// A Tuesday, 10:00 local time.
const NOW = new Date(2026, 11, 15, 10, 0, 0, 0).getTime();
const local = (...parts) => new Date(...parts).toISOString();
const reset = (text) => detectUsageLimit(text, { now: NOW });

test('the notices of each host are recognized, with the reset moment each one names', () => {
  const cases = [
    ["You've hit your session limit · resets 3:45pm", local(2026, 11, 15, 15, 45), 'clock'],
    ['5-hour limit reached ∙ resets 11am', local(2026, 11, 15, 11, 0), 'clock'],
    ["You've hit your limit · resets 3pm (America/Sao_Paulo)", local(2026, 11, 15, 15, 0), 'clock'],
    ['Claude usage limit reached. Your limit will reset at 3pm', local(2026, 11, 15, 15, 0), 'clock'],
    ["You've hit your weekly limit · resets Mon 12:00am", local(2026, 11, 21, 0, 0), 'clock'],
    ["You've hit your weekly limit · resets Dec 19 at 5pm", local(2026, 11, 19, 17, 0), 'clock'],
    [`Claude AI usage limit reached|${Math.floor(NOW / 1000) + 7200}`, new Date(NOW + 7200000).toISOString(), 'epoch'],
    ["You've hit your usage limit. Upgrade to Pro or try again in 3 hours 42 minutes.", new Date(NOW + (3 * 60 + 42) * 60000).toISOString(), 'relative'],
    ["You've hit your usage limit. Try again in 1 day 23 hours 37 minutes", new Date(NOW + ((24 + 23) * 60 + 37) * 60000).toISOString(), 'relative'],
    ["You've hit your usage limit. Add credits to continue, or try again at 11:07.", local(2026, 11, 15, 11, 7), 'clock'],
    ["You've hit your usage limit. To get more access now, try again at Jul 7th, 2027 12:35 AM.", local(2027, 6, 7, 0, 35), 'clock'],
    ['RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 4h13m9s', new Date(NOW + (4 * 3600 + 13 * 60 + 9) * 1000).toISOString(), 'relative'],
    ['You have exhausted your capacity on this model. Your quota will reset after 2s.', new Date(NOW + 2000).toISOString(), 'relative']
  ];
  for (const [text, resetsAt, source] of cases) {
    const found = reset(text);
    assert.ok(found, `not recognized: ${text}`);
    assert.deepEqual([found.resets_at, found.source], [resetsAt, source], text);
  }
});

test('a notice with no moment it can read is still a usage limit, with no reset time', () => {
  for (const text of [
    "You've hit your usage limit. Upgrade to Plus to continue using Codex, or try again later.",
    "You've hit your usage limit. Upgrade to Pro, or wait for limits to reset (every 5h and every week.)",
    '{"type":"result","is_error":true,"error_type":"grace_daily_limit_reached"}',
    'error: usage_limit_reached'
  ]) {
    const found = reset(text);
    assert.ok(found, `not recognized: ${text}`);
    assert.deepEqual([found.resets_at, found.source], [null, null], text);
  }
});

test('a clock that passed a moment ago is the reset that just happened, an older one is tomorrow', () => {
  const justPassed = reset("You've hit your session limit · resets 9:58am");
  assert.equal(justPassed.resets_at, local(2026, 11, 15, 9, 58));
  const tomorrow = reset("You've hit your session limit · resets 9am");
  assert.equal(tomorrow.resets_at, local(2026, 11, 16, 9, 0));
});

test('other failures and the worker\'s own material are never read as a usage limit', () => {
  for (const text of [
    'Error: Rate limit reached for requests. Please try again in 20s.',
    'error: rate_limit_reached',
    'You exceeded your current quota, please check your plan and billing details.',
    'This request exceeded the context limit of the model.',
    'AssertionError: retry exceeded the limit of 5 attempts',
    'not ok 4 - shows "usage limit" in the billing page',
    'TypeError: Cannot read properties of undefined (reading \'limit\')',
    ''
  ]) {
    assert.equal(reset(text), null, text);
  }
  // A structured stream repeats what the worker read; only the host's own
  // result or error event can carry the notice.
  const read = '{"type":"user","message":{"content":[{"type":"tool_result","content":"You\'ve hit your session limit · resets 3:45pm"}]}}';
  const said = '{"type":"assistant","message":{"content":[{"type":"text","text":"The page now shows: 5-hour limit reached ∙ resets 11am"}]}}';
  assert.equal(reset(`${read}\n${said}`), null);
  const host = '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"You\'ve hit your session limit · resets 3:45pm"}';
  assert.equal(reset(`${read}\n${host}`).resets_at, local(2026, 11, 15, 15, 45));
  const failed = '{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit. Try again in 2 hours 5 minutes."}}';
  assert.equal(reset(failed).resets_at, new Date(NOW + 125 * 60000).toISOString());
});

test('only the end of the output is read: a failed exit over its tail, a clean exit over its final words', () => {
  const notice = "You've hit your session limit · resets 3:45pm";
  const buried = [notice, ...Array.from({ length: 25 }, (_, index) => `line ${index}`)].join('\n');
  assert.equal(reset(buried), null, 'a notice 25 lines before the end is the past, not the cause');

  const fourBack = [notice, 'a', 'b', 'c'].join('\n');
  assert.ok(usageLimitAtExit({ code: 1, stdout: fourBack, stderr: '', now: NOW }));
  assert.equal(usageLimitAtExit({ code: 0, stdout: fourBack, stderr: '', now: NOW }), null);
  assert.ok(usageLimitAtExit({ code: 0, stdout: `working\n${notice}`, stderr: '', now: NOW }));
  assert.ok(usageLimitAtExit({ code: 1, stdout: 'working', stderr: notice, now: NOW }), 'either stream can carry it');
  assert.equal(usageLimitAtExit({ code: 1, stdout: 'Segmentation fault', stderr: 'core dumped', now: NOW }), null);
});

test('a long line keeps the part that names the limit', () => {
  const found = reset(`{"type":"result","is_error":true,"padding":"${'x'.repeat(900)}","result":"You've hit your session limit · resets 3:45pm"}`);
  assert.match(found.line, /hit your session limit/);
  assert.ok(found.line.length <= 300);
});

test('the wait reaches the reset plus a margin, and is refused past the ceiling', () => {
  const settings = { maxWaitMs: 6 * 3600000, unknownWaitMs: 30 * 60000, bufferMs: 60000, maxWaits: 12 };
  const inTwoHours = { resets_at: new Date(NOW + 2 * 3600000).toISOString() };
  assert.deepEqual(planUsageLimitWait(inTwoHours, { now: NOW, settings }), {
    wait: true, until: new Date(NOW + 2 * 3600000 + 60000).toISOString(), ms: 2 * 3600000 + 60000, resets_at: inTwoHours.resets_at
  });

  const unknown = planUsageLimitWait({ resets_at: null }, { now: NOW, settings });
  assert.deepEqual([unknown.wait, unknown.ms, unknown.resets_at], [true, 30 * 60000, null]);

  const weekly = planUsageLimitWait({ resets_at: new Date(NOW + 3 * 86400000).toISOString() }, { now: NOW, settings });
  assert.deepEqual([weekly.wait, weekly.reason], [false, 'reset_beyond_ceiling']);

  const spent = planUsageLimitWait(inTwoHours, { now: NOW, waitedMs: 5 * 3600000, settings });
  assert.deepEqual([spent.wait, spent.reason], [false, 'reset_beyond_ceiling'], 'the ceiling counts the waits already spent');
  assert.equal(planUsageLimitWait({ resets_at: null }, { now: NOW, waitedMs: 6 * 3600000, settings }).reason, 'wait_budget_exhausted');
  assert.equal(planUsageLimitWait(inTwoHours, { now: NOW, waits: 12, settings }).reason, 'waits_exhausted');
  assert.equal(planUsageLimitWait(inTwoHours, { now: NOW, settings: { ...settings, maxWaitMs: 0 } }).reason, 'waiting_off');

  const already = planUsageLimitWait({ resets_at: new Date(NOW - 30000).toISOString() }, { now: NOW, settings });
  assert.deepEqual([already.wait, already.ms], [true, 60000], 'a reset already behind still waits the margin');
});

test('the knobs come from the environment and ignore what is not a duration', () => {
  assert.deepEqual(usageLimitSettings({}), { maxWaitMs: 21600000, unknownWaitMs: 1800000, bufferMs: 60000, maxWaits: 12 });
  const set = usageLimitSettings({ AIOSON_USAGE_LIMIT_MAX_WAIT_MS: '0', AIOSON_USAGE_LIMIT_UNKNOWN_WAIT_MS: '5000', AIOSON_USAGE_LIMIT_BUFFER_MS: 'soon' });
  assert.deepEqual([set.maxWaitMs, set.unknownWaitMs, set.bufferMs], [0, 5000, 60000]);
});

// A fake clock: `sleep` advances it and records what was asked.
function fakeTime(start = NOW) {
  let at = start;
  const slept = [];
  return { now: () => at, slept, sleep: async (ms) => { slept.push(ms); at += ms; return true; } };
}

test('runs again after the wait, keeps beating during it, and returns the first outcome that is not a limit', async () => {
  const time = fakeTime();
  const settings = { maxWaitMs: 6 * 3600000, unknownWaitMs: 30 * 60000, bufferMs: 60000, maxWaits: 12 };
  const outcomes = [
    { kind: 'unavailable', limit: { host: 'claude', model: 'm', resets_at: new Date(NOW + 10 * 60000).toISOString() } },
    { kind: 'unavailable', limit: { host: 'claude', model: 'm', resets_at: null } },
    { kind: 'passed' }
  ];
  const waits = [];
  const beats = [];
  let runs = 0;
  const result = await runThroughUsageLimit({
    run: async () => outcomes[runs++],
    limitOf: (outcome) => outcome.limit || null,
    now: time.now, sleep: time.sleep, settings, beatMs: 5 * 60000,
    onWait: (wait) => waits.push(wait),
    onBeat: (beat) => beats.push(beat.left_ms)
  });
  assert.deepEqual(result, { kind: 'passed' });
  assert.equal(runs, 3);
  assert.deepEqual(waits.map((wait) => [wait.waits, wait.plan.ms]), [[1, 11 * 60000], [2, 30 * 60000]]);
  assert.match(waits[0].sentence, /^claude\/m reported its usage limit \(resets at .*\); waiting 11 min, until .*, then running this again — stopping the run cancels the wait$/);
  assert.match(waits[1].sentence, /gave no reset time\); waiting 30 min/);
  assert.deepEqual(time.slept.slice(0, 3), [5 * 60000, 5 * 60000, 60000], 'the wait is cut in beats');
  assert.deepEqual(beats.slice(0, 3), [11 * 60000, 6 * 60000, 60000]);
});

test('a wait that will not happen hands the outcome back with the reason a person can act on', async () => {
  const time = fakeTime();
  const settings = { maxWaitMs: 6 * 3600000, unknownWaitMs: 30 * 60000, bufferMs: 60000, maxWaits: 12 };
  const weekly = { kind: 'unavailable', limit: { host: 'codex', resets_at: new Date(NOW + 3 * 86400000).toISOString() } };
  const result = await runThroughUsageLimit({
    run: async () => weekly, limitOf: (outcome) => outcome.limit, now: time.now, sleep: time.sleep, settings,
    onGiveUp: (outcome, sentence, plan) => ({ ...outcome, detail: sentence, gave_up: plan.reason })
  });
  assert.equal(result.gave_up, 'reset_beyond_ceiling');
  assert.match(result.detail, /^codex reported its usage limit \(resets at .*\); not waiting: that is 72 h 1 min away, more than the engine waits\. Run it again after the reset, or route this work to another authorized host$/);
  assert.deepEqual(time.slept, []);

  const off = describeUsageLimit({ host: 'claude' }, planUsageLimitWait({ resets_at: null }, { now: NOW, settings: { ...settings, maxWaitMs: 0 } }));
  assert.match(off, /not waiting: waiting is turned off \(AIOSON_USAGE_LIMIT_MAX_WAIT_MS=0\)/);
});

test('a limit that never lifts stops at the ceiling instead of waiting forever', async () => {
  const time = fakeTime();
  const settings = { maxWaitMs: 2 * 3600000, unknownWaitMs: 30 * 60000, bufferMs: 60000, maxWaits: 12 };
  let runs = 0;
  const result = await runThroughUsageLimit({
    run: async () => { runs += 1; return { kind: 'unavailable', limit: { resets_at: null } }; },
    limitOf: (outcome) => outcome.limit, now: time.now, sleep: time.sleep, settings,
    onGiveUp: (outcome, sentence, plan) => ({ ...outcome, gave_up: plan.reason })
  });
  assert.equal(result.gave_up, 'wait_budget_exhausted');
  assert.equal(runs, 5, 'four waits of 30 min fit in 2 h; the fifth run is the last');
});

test('stopping the run cancels the wait at once', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = runThroughUsageLimit({
    run: async () => ({ kind: 'unavailable', limit: { resets_at: null } }),
    limitOf: (outcome) => outcome.limit,
    signal: controller.signal,
    settings: { maxWaitMs: 3600000, unknownWaitMs: 600000, bufferMs: 0, maxWaits: 12 },
    whenAborted: (outcome) => ({ ...outcome, kind: 'aborted' })
  });
  setTimeout(() => controller.abort(), 20);
  const result = await pending;
  assert.equal(result.kind, 'aborted');
  assert.ok(Date.now() - started < 5000);
  assert.equal(await sleepWithSignal(1000, controller.signal), false, 'an aborted signal never sleeps');
  assert.equal(await sleepWithSignal(1, null), true);
});

// ───────────────────────── the host process ─────────────────────────

// A host that ends as `script` says: node stands in for the executable.
function hostThat(script) {
  const adapter = createAdapter('codex', () => ['-e', script]);
  adapter.probe = () => ({ external_process: true, executable: process.execPath, source: 'test' });
  return adapter.execute({ mode: 'external', model: 'x', cwd: process.cwd(), prompt_text: 'x' });
}

test('a host that stops on its usage limit is unavailable capacity with the reset it named, on either stream', async () => {
  const before = Date.now();
  const onStdout = await hostThat('console.log("working");console.log("You\'ve hit your usage limit. Try again in 2 hours 5 minutes.");process.exit(1)');
  assert.equal(onStdout.ok, false);
  assert.equal(onStdout.reason, 'capacity');
  assert.equal(onStdout.usage_limit.source, 'relative');
  const resetIn = Date.parse(onStdout.usage_limit.resets_at) - before;
  assert.ok(resetIn > 124 * 60000 && resetIn < 126 * 60000 + 30000, `reset in ${resetIn} ms`);
  assert.match(onStdout.usage_limit.notice, /hit your usage limit/);
  assert.match(onStdout.error, /hit your usage limit/, 'the notice is the error a person reads');

  const onStderr = await hostThat('console.error("5-hour limit reached");process.exit(1)');
  assert.deepEqual([onStderr.reason, onStderr.usage_limit.resets_at], ['capacity', null]);
});

test('a host that returns 0 after refusing the turn carries the notice; a plain exit keeps its shape', async () => {
  const refused = await hostThat('console.log("You\'ve hit your session limit")');
  assert.equal(refused.ok, true);
  assert.equal(refused.usage_limit.resets_at, null);

  const clean = await hostThat('console.log("done")');
  assert.deepEqual(Object.keys(clean), ['ok', 'code', 'resolver_source']);

  const crashed = await hostThat('console.error("TypeError: cannot read properties of undefined");process.exit(1)');
  assert.equal(crashed.reason, 'crash');
  assert.equal('usage_limit' in crashed, false);

  const rate = await hostThat('console.error("Rate limit reached for requests");process.exit(1)');
  assert.equal(rate.reason, 'capacity');
  assert.equal('usage_limit' in rate, false, 'a rate limit keeps the capacity policy it always had, with no reset to wait for');
});

test('the attempt record keeps the notice, and an attempt without one gains no field', async () => {
  const manifest = defaults('x');
  const limit = { resets_at: null, source: null, notice: 'usage limit reached' };
  const limited = await executeWithCapacityPolicy({
    manifest, resolved: manifest.agents.qa, input: {},
    adapterRegistry: { [manifest.agents.qa.host]: { execute: async () => ({ ok: false, reason: 'capacity', usage_limit: limit }) } }
  });
  assert.equal(limited.reason, 'capacity');
  assert.deepEqual(limited.history[0].usage_limit, limit);

  const plain = await executeWithCapacityPolicy({
    manifest, resolved: manifest.agents.qa, input: {},
    adapterRegistry: { [manifest.agents.qa.host]: { execute: async () => ({ ok: false, reason: 'capacity' }) } }
  });
  assert.equal('usage_limit' in plain.history[0], false);
});
