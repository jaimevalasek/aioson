'use strict';

/**
 * usage-limit — a subscription host that stops because its usage window is
 * spent is not a worker that crashed.
 *
 * The host says so in its last words ("You've hit your session limit · resets
 * 3:45pm", "try again in 3 hours 42 minutes", "Your quota will reset after
 * 4h13m9s") and exits. Read as a crash, that stop burns a correction round or
 * pauses an unattended run for a person who is asleep, while the same command
 * works again by itself when the window resets.
 *
 * Three pure steps, shared by every engine that spawns a host:
 *   - detectUsageLimit: the end of the host's output names a usage limit, and
 *     when it will reset if the host said it;
 *   - planUsageLimitWait: wait until that moment (plus a margin) or a fixed
 *     interval when no moment was given, never past the configured ceiling;
 *   - runThroughUsageLimit: run, wait, run again, keeping the caller's
 *     heartbeat alive and stopping the moment the caller's signal aborts.
 *
 * Only the tail is read: a worker that merely writes about limits (a feature
 * that implements one) does not end its output with the host's own notice.
 */

const TAIL_LINES = 20;
const FINAL_LINES = 3;
const LINE_EXCERPT = 300;
const CLOCK_GRACE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_WAIT_MS = 6 * 60 * 60 * 1000;
const DEFAULT_UNKNOWN_WAIT_MS = 30 * 60 * 1000;
const DEFAULT_BUFFER_MS = 60 * 1000;
const MAX_WAITS = 12;

const WINDOW = '(?:usage|session|weekly|daily|monthly|plan|subscription|message|\\d+[- ]hour|five[- ]hour)';
const LIMIT_PATTERNS = [
  new RegExp(`\\b(?:hit|reached|exceeded)\\s+your\\s+(?:${WINDOW}\\s+)?limit\\b`, 'i'),
  new RegExp(`\\b(?:hit|reached|exceeded)\\s+the\\s+${WINDOW}\\s+limit\\b`, 'i'),
  new RegExp(`\\b${WINDOW}\\s+limit\\s+reached\\b`, 'i'),
  /\bexhausted your (?:capacity|quota)\b/i,
  // An error code such as usage_limit_reached; a rate limit is another failure.
  /\b(?!rate_limit)(?:[a-z]+_)*limit_reached\b/
];

const UNIT_MS = { d: 86400000, h: 3600000, m: 60000, s: 1000 };
const DURATION = /(\d+(?:\.\d+)?)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)(?![a-z])/gi;
const RELATIVE = /\b(?:try again|retry|resets?|available(?: again)?)\s+(?:in|after)\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i;
const ABSOLUTE = /\b(?:will reset at|resets? at|resets?|try again at|again at)\s+(.{1,60})/i;
const EPOCH = /\|\s*(\d{13}|\d{10})\b/;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MONTH_DAY = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?/i;
const WEEKDAY = /\b(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs?|rsday)?|fri(?:day)?|sat(?:urday)?)\b/i;
const CLOCK = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?![a-z0-9])/i;

function limitMatch(line) {
  for (const pattern of LIMIT_PATTERNS) {
    const match = pattern.exec(line);
    if (match) return match;
  }
  return null;
}

// A host that streams structured events repeats in them everything the worker
// read and wrote. Only an event in which the host itself reports the end of
// the turn (a result, an error, a failure) can carry its notice; the rest of
// the stream is the worker's material and is never read as one.
function hostWords(line) {
  if (line[0] !== '{') return line;
  let event;
  try { event = JSON.parse(line); } catch { return line; }
  if (!event || typeof event !== 'object') return line;
  const kind = `${event.type || ''} ${event.subtype || ''}`.toLowerCase();
  const speaks = event.is_error === true || event.error !== undefined || /result|error|fail/.test(kind);
  return speaks ? line : '';
}

function parseDuration(text) {
  let total = 0;
  let seen = false;
  for (const match of String(text).matchAll(DURATION)) {
    total += Number(match[1]) * UNIT_MS[match[2][0].toLowerCase()];
    seen = true;
  }
  return seen ? Math.round(total) : null;
}

// A 13- or 10-digit instant after a pipe; only one that can be a reset time.
function parseEpoch(text, now) {
  const match = EPOCH.exec(text);
  if (!match) return null;
  const at = match[1].length === 13 ? Number(match[1]) : Number(match[1]) * 1000;
  return at > now - 86400000 && at < now + 30 * 86400000 ? at : null;
}

// Hour and minute of a clock that says which half of the day it means: with
// minutes ("11:07") or with am/pm ("3pm"). A bare number is not a time.
// `before` is the text ahead of the clock, where a weekday would be.
function parseClock(text) {
  const match = CLOCK.exec(text);
  if (!match || (match[2] === undefined && !match[3])) return null;
  const half = (match[3] || '').toLowerCase();
  let hour = Number(match[1]);
  if (half === 'pm' && hour < 12) hour += 12;
  if (half === 'am' && hour === 12) hour = 0;
  const minute = Number(match[2] || 0);
  return hour > 23 || minute > 59 ? null : { hour, minute, before: text.slice(0, match.index) };
}

function dayOfClock(now, clock) {
  const at = new Date(now);
  at.setHours(clock.hour, clock.minute, 0, 0);
  return at;
}

// The moment a local clock text names. A time that passed within the last few
// minutes is the reset that just happened, not tomorrow's.
function parseAbsolute(text, now) {
  const match = ABSOLUTE.exec(text);
  if (!match) return null;
  const rest = match[1];
  const date = MONTH_DAY.exec(rest);
  const clock = parseClock(date ? rest.replace(date[0], ' ') : rest);
  if (!clock) return null;
  if (date) {
    const year = date[3] ? Number(date[3]) : new Date(now).getFullYear();
    const at = new Date(year, MONTHS.indexOf(date[1].slice(0, 3).toLowerCase()), Number(date[2]), clock.hour, clock.minute, 0, 0);
    if (!date[3] && at.getTime() < now - 86400000) at.setFullYear(year + 1);
    return at.getTime();
  }
  const at = dayOfClock(now, clock);
  const weekday = WEEKDAY.exec(clock.before);
  if (weekday) {
    const ahead = (WEEKDAYS.indexOf(weekday[1].slice(0, 3).toLowerCase()) - at.getDay() + 7) % 7;
    at.setDate(at.getDate() + ahead);
    if (at.getTime() < now - CLOCK_GRACE_MS) at.setDate(at.getDate() + 7);
    return at.getTime();
  }
  if (at.getTime() < now - CLOCK_GRACE_MS) at.setDate(at.getDate() + 1);
  return at.getTime();
}

function parseReset(text, now) {
  const epoch = parseEpoch(text, now);
  if (epoch !== null) return { resets_at: new Date(epoch).toISOString(), source: 'epoch' };
  const relative = RELATIVE.exec(text);
  const duration = relative ? parseDuration(relative[1]) : null;
  if (duration !== null) return { resets_at: new Date(now + duration).toISOString(), source: 'relative' };
  const absolute = parseAbsolute(text, now);
  if (absolute !== null) return { resets_at: new Date(absolute).toISOString(), source: 'clock' };
  return { resets_at: null, source: null };
}

/**
 * `{ line, resets_at, source }` when one of the last `lines` non-empty lines
 * of `text` is a host saying its usage limit is spent; null otherwise.
 * `resets_at` is null when the host gave no moment this could read.
 */
function detectUsageLimit(text, { now = Date.now(), lines = TAIL_LINES } = {}) {
  const tail = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-lines).map(hostWords);
  for (let index = tail.length - 1; index >= 0; index -= 1) {
    const match = limitMatch(tail[index]);
    if (!match) continue;
    const from = Math.max(0, match.index - 60);
    // The reset is said on the same line or on the next one.
    return { line: tail[index].slice(from, from + LINE_EXCERPT), ...parseReset(tail.slice(index, index + 2).join(' '), now) };
  }
  return null;
}

/**
 * The notice of a host process that ended, from the end of either stream. A
 * failed exit is read over its whole tail; a clean exit only over its final
 * words, where a host that returns 0 after refusing the request leaves it.
 */
function usageLimitAtExit({ code, stdout, stderr, now = Date.now() }) {
  const lines = code === 0 ? FINAL_LINES : TAIL_LINES;
  return detectUsageLimit(stderr, { now, lines }) || detectUsageLimit(stdout, { now, lines });
}

function readMs(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

/** The waiting knobs; `AIOSON_USAGE_LIMIT_MAX_WAIT_MS=0` never waits. */
function usageLimitSettings(env = process.env) {
  return {
    maxWaitMs: readMs(env.AIOSON_USAGE_LIMIT_MAX_WAIT_MS, DEFAULT_MAX_WAIT_MS),
    unknownWaitMs: readMs(env.AIOSON_USAGE_LIMIT_UNKNOWN_WAIT_MS, DEFAULT_UNKNOWN_WAIT_MS),
    bufferMs: readMs(env.AIOSON_USAGE_LIMIT_BUFFER_MS, DEFAULT_BUFFER_MS),
    maxWaits: MAX_WAITS
  };
}

/**
 * `{ wait: true, ms, until, resets_at }`, or `{ wait: false, reason }` when
 * waiting is off, the reset is further than the ceiling allows, or the waits
 * already spent leave no room. A wait never starts that would cross the
 * ceiling: a weekly limit is a person's decision, not a sleep.
 */
function planUsageLimitWait(limit, { now = Date.now(), waitedMs = 0, waits = 0, settings = usageLimitSettings() } = {}) {
  if (!limit) return { wait: false, reason: 'no_limit' };
  if (!settings.maxWaitMs) return { wait: false, reason: 'waiting_off' };
  const resetsAt = limit.resets_at ? Date.parse(limit.resets_at) : NaN;
  const known = Number.isFinite(resetsAt);
  const ms = known ? Math.max(0, resetsAt - now) + settings.bufferMs : settings.unknownWaitMs;
  const facts = { ms, resets_at: known ? limit.resets_at : null };
  if (waits >= settings.maxWaits) return { wait: false, reason: 'waits_exhausted', ...facts };
  if (waitedMs + ms > settings.maxWaitMs) return { wait: false, reason: known ? 'reset_beyond_ceiling' : 'wait_budget_exhausted', ...facts };
  return { wait: true, until: new Date(now + ms).toISOString(), ...facts };
}

/** Resolves true after `ms`, false as soon as `signal` aborts. */
function sleepWithSignal(ms, signal) {
  return new Promise((resolve) => {
    if (signal && signal.aborted) { resolve(false); return; }
    let timer = null;
    const onAbort = () => { clearTimeout(timer); resolve(false); };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, Math.max(0, ms));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

// One wait, cut in beats: whoever watches the run sees it alive and waiting.
async function waitInBeats({ ms, beatMs, sleep, signal, onBeat }) {
  let left = ms;
  while (left > 0) {
    onBeat(left);
    const slice = beatMs > 0 ? Math.min(left, beatMs) : left;
    if (!await sleep(slice, signal)) return false;
    left -= slice;
  }
  return true;
}

function describeWait(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`;
}

/** One sentence a person can act on, for the wait that starts or the one refused. */
function describeUsageLimit(limit, plan) {
  const who = limit.host ? `${limit.host}${limit.model ? `/${limit.model}` : ''}` : 'the host';
  const reset = plan.resets_at ? `resets at ${plan.resets_at}` : 'gave no reset time';
  if (plan.wait) return `${who} reported its usage limit (${reset}); waiting ${describeWait(plan.ms)}, until ${plan.until}, then running this again — stopping the run cancels the wait`;
  const why = {
    waiting_off: 'waiting is turned off (AIOSON_USAGE_LIMIT_MAX_WAIT_MS=0)',
    reset_beyond_ceiling: `that is ${describeWait(plan.ms)} away, more than the engine waits`,
    wait_budget_exhausted: 'the time the engine waits for a reset is spent',
    waits_exhausted: 'the limit came back after every wait'
  }[plan.reason] || plan.reason;
  return `${who} reported its usage limit (${reset}); not waiting: ${why}. Run it again after the reset, or route this work to another authorized host`;
}

/**
 * Runs `run()` until it ends for a reason other than a usage limit, waiting
 * between runs. `limitOf(outcome)` is the caller's reading of its own outcome
 * (null: not a usage limit). The caller keeps its channels: `onWait` when a
 * wait starts, `onBeat` during it, `onGiveUp(outcome, sentence, plan)` to
 * shape the outcome of a wait that will not happen, and `whenAborted(outcome)`
 * for a wait its signal cut short.
 */
async function runThroughUsageLimit({
  run, limitOf, signal = null, now = Date.now, sleep = sleepWithSignal, settings = usageLimitSettings(),
  beatMs = 0, onWait = () => {}, onBeat = () => {}, onGiveUp = (outcome) => outcome, whenAborted = (outcome) => outcome
}) {
  let waitedMs = 0;
  let waits = 0;
  for (;;) {
    const outcome = await run();
    const limit = limitOf(outcome);
    if (!limit) return outcome;
    const plan = planUsageLimitWait(limit, { now: now(), waitedMs, waits, settings });
    const sentence = describeUsageLimit(limit, plan);
    if (!plan.wait) return onGiveUp(outcome, sentence, plan);
    onWait({ limit, plan, sentence, waits: waits + 1 });
    const waited = await waitInBeats({ ms: plan.ms, beatMs, sleep, signal, onBeat: (left) => onBeat({ limit, plan, left_ms: left }) });
    if (!waited) return whenAborted(outcome);
    waitedMs += plan.ms;
    waits += 1;
  }
}

module.exports = {
  detectUsageLimit,
  usageLimitAtExit,
  usageLimitSettings,
  planUsageLimitWait,
  runThroughUsageLimit,
  describeUsageLimit,
  sleepWithSignal
};
