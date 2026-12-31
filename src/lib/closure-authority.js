'use strict';

/**
 * Who closes a feature final QA accepted.
 *
 * Closing used to need `.aioson/closure-policy.json`, a file no agent ever
 * offered, while QA was told not to close: accepted features stayed in
 * progress for weeks (measured: 22 of 23 projects on Autopilot had no policy).
 * Highest precedence first:
 *   - a measured benchmark round never closes: the caller reads its artifacts;
 *   - `--step` never closes by itself in this activation;
 *   - the owner's recorded choice (`auto_close` in the policy) decides;
 *   - no recorded choice: Autopilot closes;
 *   - otherwise the owner is asked, and the answer is recorded.
 *
 * Closing never skips a gate and never authorizes commit, publish or minor
 * followups (`enabled` in the same policy, always the owner's explicit choice).
 * An unreadable policy throws: it is never an authorization.
 */

const { readPolicy } = require('./delivery-followups');
const { isMeasuredRun } = require('./measured-run');

/** @returns {Promise<{auto_close: boolean, source: string, ask: null|'once'|'this_feature', policy: object}>} */
async function closureAuthority(root, { slug = null, auto = false, step = false } = {}) {
  const policy = await readPolicy(root);
  if (isMeasuredRun(root)) return { auto_close: false, source: 'measured_run', ask: null, policy };
  // Only a recorded policy carries who authorized it (readPolicy).
  const recorded = Boolean(policy.authorized_by);
  if (step === true) return { auto_close: false, source: 'step', ask: recorded ? 'this_feature' : 'once', policy };
  if (recorded) return { auto_close: policy.auto_close, source: 'owner', ask: policy.auto_close ? null : 'this_feature', policy };
  const signal = await require('../autopilot-signal').resolveAutopilotSignal(root, { slug, auto, step });
  return { auto_close: signal.enabled, source: signal.enabled ? 'autopilot' : 'undecided', ask: signal.enabled ? null : 'once', policy };
}

const REMEMBER = {
  on: 'aioson feature:closure . --auto-close=on --by="<owner>"',
  off: 'aioson feature:closure . --auto-close=off --by="<owner>"'
};

/** The question the agent puts to the owner, with what it runs for each answer. */
function closureQuestion(ask, slug, command) {
  if (!ask || !command) return null;
  const keep = { choice: 'Leave it open', run: [] };
  const options = ask === 'once'
    ? [
      { choice: 'Close it, and from now on close every feature QA approves (recommended)', run: [REMEMBER.on, command] },
      { choice: 'Close this one, and ask again next time', run: [REMEMBER.off, command] },
      keep
    ]
    : [{ choice: 'Close it (recommended)', run: [command] }, keep];
  return { feature: slug, remembers_answer: ask === 'once', options };
}

function closureQuestionLines(question) {
  return [
    `QA approved ${question.feature} and it is still open. Ask the owner in the chat now, in their language, and run what they choose; the owner types no command:`,
    ...question.options.map((option, index) => `  ${index + 1}. ${option.choice}${option.run.length ? ': ' + option.run.join('  then  ') : ''}`)
  ];
}

/** What the agent has to relay about the closing, in the order it prints. */
function closureLines(closure, slug) {
  if (!closure) return [];
  if (closure.question) return closureQuestionLines(closure.question);
  if (closure.attempted && closure.ok && closure.state !== 'awaiting_validation') {
    return [`Feature ${slug} closed; followups: ${(closure.followup_plans || []).length}.`, ...(closure.repeated_gaps || []).map((gap) => gap.question)];
  }
  if (closure.attempted && !closure.ok) {
    const missing = (closure.missing || []).slice(0, 5).map((item) => `  - ${item}`);
    return [`Closure pending: ${closure.reason || closure.error}. ${closure.command || ''}`.trim(), ...missing];
  }
  return closure.command ? [`Closure pending: ${closure.command}`] : [];
}

module.exports = { closureAuthority, closureQuestion, closureLines };
