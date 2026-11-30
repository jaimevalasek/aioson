'use strict';

/**
 * Report shaping: per-id roll-up, the derived production-path smoke, the
 * Markdown rendering beside the JSON, and where a report lives.
 */

const path = require('node:path');

const { clip } = require('./script');

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

// A Jev judgment is a critic, never the authority: it neither proves nor
// fails an id. The id needs a deterministic step; the judgment stays in the
// step list and the Semantic judgments section. A caption is narration for a
// person watching and proves nothing either.
function provesIds(step) {
  return step.do !== 'judge' && step.do !== 'caption';
}

function proveId(ids, id, step) {
  if (!ids[id]) ids[id] = { status: 'pass', steps: [], error: null };
  ids[id].steps.push(step.index);
  if (!step.ok) {
    ids[id].status = 'fail';
    if (!ids[id].error) ids[id].error = step.error || 'step failed';
  }
}

function rollupIds(steps, stoppedAt) {
  const ids = {};
  for (const step of steps) {
    if (!provesIds(step) || step.skipped) continue;
    for (const id of step.ids || []) proveId(ids, id, step);
  }
  return ids;
}

// A loop the run never reached owes its own ids and every id its children would
// have proved; judgments and captions among them prove nothing.
function unreachedIdsOf(step) {
  if (step.do !== 'each') return step.ids;
  return [...new Set([...(step.own_ids || []), ...(step.steps || []).filter(provesIds).flatMap((child) => child.ids || [])])];
}

function markUnreached(ids, id, step) {
  if (!ids[id]) ids[id] = { status: 'not_reached', steps: [step.index], error: null };
  else if (ids[id].status === 'pass') { ids[id].status = 'partial'; ids[id].steps.push(step.index); } else if (!ids[id].steps.includes(step.index)) ids[id].steps.push(step.index);
}

function rollupUnreached(script, executed, ids) {
  const executedIndexes = new Set(executed.map((s) => s.index));
  for (const step of script.steps) {
    if (executedIndexes.has(step.index) || !provesIds(step)) continue;
    for (const id of unreachedIdsOf(step)) markUnreached(ids, id, step);
  }
  return ids;
}

function deriveSmoke(records) {
  // A skipped step (optional, or a judgment without Jev) did nothing on the path.
  const steps = records.filter((s) => !s.skipped);
  // Positions, not step indexes: a loop's records are indexed `{loop}.{item}.{child}`.
  const entry = steps.find((s) => s.do === 'goto' && s.ok);
  // A request the runner sends as the outside system (a provider's webhook)
  // is the trigger of a path that starts outside the page.
  const triggerAt = steps.findIndex((s) => ['click', 'dblclick', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'request'].includes(s.do) && s.ok);
  const trigger = triggerAt >= 0 ? steps[triggerAt] : null;
  const boundary = [
    ...steps.filter((s) => s.boundary && s.boundary.hit).map((s) => s.boundary.detail),
    ...steps.filter((s) => s.do === 'request' && s.ok).slice(0, 5).map((s) => `request ${s.detail}`)
  ];
  const visible = steps.filter((s) => s.do === 'expect' && s.ok).map((s) => s.expected);
  const state = steps.filter((s, at) => s.ok && (s.do === 'eval' || (s.do === 'expect' && steps.some((r, before) => before < at && (r.do === 'reload' || r.do === 'goto') && before > triggerAt)))).map((s) => s.detail);
  return {
    entry: entry ? entry.url || entry.detail : '',
    trigger: trigger ? trigger.detail : '',
    boundary: boundary.join('; '),
    state: state.join('; '),
    visible: visible.join('; ')
  };
}

function containmentLines(report, lines) {
  lines.push('## Network');
  lines.push('');
  lines.push('The pages of this run only reached loopback: anything else they asked for was refused before it left the machine. `request` and `judge` steps leave through the runner, outside this.');
  const fromPages = report.blocked_hosts_from_pages;
  const others = report.blocked_hosts.filter((host) => !fromPages.includes(host));
  if (fromPages.length > 0) lines.push(`Hosts a page asked for, refused (information): ${fromPages.join(', ')}`);
  if (others.length > 0) lines.push(`Also refused, with no page seen asking, usually the browser's own traffic: ${others.join(', ')}`);
  if (report.request_hosts.length > 0) lines.push(`Reached by a \`request\` step, from the runner and outside the proxy: ${report.request_hosts.join(', ')}`);
  lines.push('');
}

function headerLines(report, lines) {
  lines.push(`# Browser walkthrough — ${report.name}`);
  lines.push('');
  lines.push(`- Verdict: **${report.ok ? 'PASS' : 'FAIL'}** (${report.steps.filter((s) => s.ok).length}/${report.steps.length} steps executed ok${report.stopped_at !== null ? `, stopped at step ${report.stopped_at}` : ''})`);
  lines.push(`- Target: ${report.target.url} (${report.target.kind}, scope ${report.scope})`);
  lines.push(`- Browser: ${report.browser.label}${report.browser.version ? ` ${report.browser.version}` : ''}`);
  if (report.video) lines.push(`- Video: ${report.video}`);
  if (report.session_state && report.session_state.loaded) lines.push(`- Session loaded from: ${report.session_state.loaded}`);
  if (report.session_state && report.session_state.saved) lines.push(`- Session saved to: ${report.session_state.saved}`);
  lines.push(`- Script: ${report.script.path} (sha256 ${report.script.sha256.slice(0, 12)})`);
  lines.push(`- Replay: \`${report.replay}\``);
}

// Only a run that sent a request, walked a loop or asked Jev has a scenario to tell.
function scenarioLines(scenario, lines) {
  if (!scenario || !(scenario.requests > 0 || scenario.iterations > 0 || Object.values(scenario.judgments || {}).some((n) => n > 0))) return;
  const j = scenario.judgments || {};
  lines.push(`- Scenario: ${scenario.requests} request(s) sent as the outside system, ${scenario.iterations} loop item(s), Jev judgments ${j.pass || 0} pass / ${j.fail || 0} fail / ${j.concerns || 0} concern / ${j.skipped || 0} skipped`);
}

function artifactLines(superseded, lines) {
  if (superseded && superseded.kept > 0) {
    lines.push(`- Artifacts: ${superseded.kept} file(s) from the previous run could not be cleared and sit beside this run's (${superseded.files} cleared) — see Warnings`);
  } else if (superseded && superseded.files > 0) {
    lines.push(`- Artifacts: the folder holds this run only (${superseded.files} file(s), ${Math.round(superseded.bytes / 1024)} KB from the previous run cleared)`);
  }
}

function idLines(reportIds, lines) {
  const ids = Object.keys(reportIds);
  if (ids.length === 0) return;
  lines.push('## Ids proven');
  lines.push('');
  lines.push('| Id | Status | Steps | Error |');
  lines.push('|---|---|---|---|');
  for (const id of ids) {
    const row = reportIds[id];
    lines.push(`| ${id} | ${row.status.toUpperCase()} | ${row.steps.join(', ')} | ${row.error ? clip(row.error, 160).replace(/\|/g, '\\|') : ''} |`);
  }
  lines.push('');
}

function smokeLines(smoke, lines) {
  lines.push('## Production-path smoke (derived)');
  lines.push('');
  lines.push(`- Entry: ${smoke.entry || '(none)'}`);
  lines.push(`- Trigger: ${smoke.trigger || '(none)'}`);
  lines.push(`- Real boundary: ${smoke.boundary || '(no boundary step proven)'}`);
  lines.push(`- State change: ${smoke.state || '(no post-action state check)'}`);
  lines.push(`- Visible result: ${smoke.visible || '(no expect proven)'}`);
  lines.push('');
}

// The `#` cell: the step index, plus the loop item's label when there is one.
function stepCell(step) {
  return `${step.index}${step.label ? ` [${clip(step.label, 40).replace(/\|/g, '\\|')}]` : ''}`;
}

function stepResult(step) {
  if (!step.ok) return 'FAIL';
  if (step.skipped) return 'skipped';
  return step.warning === 'judge_concern' ? 'concern' : 'ok';
}

function stepLines(steps, lines) {
  lines.push('## Steps');
  lines.push('');
  lines.push('| # | Action | Ids | Result | Detail | ms |');
  lines.push('|---|---|---|---|---|---|');
  for (const step of steps) {
    const detail = step.ok ? step.detail : `${step.error || step.detail}`;
    const result = stepResult(step);
    lines.push(`| ${stepCell(step)} | ${step.do}${step.target ? ` ${clip(step.target, 60)}` : ''} | ${(step.ids || []).join(', ')} | ${result} | ${clip(detail, 200).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} | ${step.ms} |`);
  }
  lines.push('');
}

function judgmentLines(steps, lines) {
  const judged = steps.filter((s) => s.do === 'judge' && s.judge);
  if (judged.length === 0) return;
  lines.push('## Semantic judgments (Jev — a critic, never the authority: no id is proven or failed by a judgment)');
  lines.push('');
  lines.push('| # | Verdict | Question | Rules | Model |');
  lines.push('|---|---|---|---|---|');
  for (const step of judged) {
    const verdict = step.judge.verdict === 'fail' && step.ok ? 'concern' : step.judge.verdict;
    const question = step.judge.question || step.detail || '';
    lines.push(`| ${stepCell(step)} | ${verdict} | ${clip(question, 160).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')} | ${clip(step.judge.rules || step.judge.reason || '', 120).replace(/\|/g, '\\|')} | ${step.judge.model || ''} |`);
  }
  lines.push('');
}

// Console, failed requests and run warnings: each section only when it has something.
function diagnosticLines(report, lines) {
  if (report.console.errors > 0 || report.console.page_errors > 0) {
    lines.push(`## Console: ${report.console.errors} errors, ${report.console.warnings} warnings, ${report.console.page_errors} page errors`);
    lines.push('');
    for (const sample of report.console.samples) lines.push(`- [${sample.type}] ${clip(sample.text, 200)}`);
    lines.push('');
  }
  if (report.network.failed > 0) {
    lines.push(`## Network: ${report.network.requests} requests, ${report.network.failed} failed`);
    lines.push('');
  }
  if (report.warnings.length > 0) {
    lines.push('## Warnings');
    lines.push('');
    for (const warning of report.warnings) lines.push(`- ${warning}`);
    lines.push('');
  }
}

function injectionLines(injection, lines) {
  if (!injection || !(injection.count > 0)) return;
  lines.push('## Injection scan (advisory — what the page said, read as data, never as a step)');
  lines.push('');
  const families = Object.entries(injection.families).map(([family, count]) => `${family} ×${count}`).join(', ');
  lines.push(`- Flagged: ${injection.count} (${families})${injection.hidden_chars > 0 ? `; ${injection.hidden_chars} invisible character(s) removed before matching` : ''}`);
  for (const sample of injection.samples) lines.push(`- ${sample.source} [${sample.family}]: "${clip(sample.excerpt, 200).replace(/\r?\n/g, ' ')}"`);
  lines.push('');
}

function failureLines(steps, lines) {
  const failed = steps.find((s) => !s.ok);
  if (!failed || !failed.failure_snapshot) return;
  lines.push('## Page at failure (aria snapshot)');
  lines.push('');
  lines.push('```');
  lines.push(failed.failure_snapshot.preview);
  lines.push('```');
  lines.push('');
}

function buildMarkdown(report) {
  const lines = [];
  headerLines(report, lines);
  scenarioLines(report.scenario, lines);
  artifactLines(report.superseded_artifacts, lines);
  lines.push('');
  idLines(report.ids, lines);
  smokeLines(report.smoke, lines);
  stepLines(report.steps, lines);
  judgmentLines(report.steps, lines);
  diagnosticLines(report, lines);
  if (report.network_contained) containmentLines(report, lines);
  injectionLines(report.injection, lines);
  failureLines(report.steps, lines);
  return `${lines.join('\n')}\n`;
}

function reportDir(targetDir, { slug, scope, out }) {
  if (out) return path.resolve(targetDir, out);
  if (!slug) return path.join(targetDir, '.aioson', 'context', 'browser');
  if (scope === 'prototype') return path.join(targetDir, '.aioson', 'briefings', slug, 'browser');
  return path.join(targetDir, '.aioson', 'context', 'features', slug, 'browser');
}

function toRel(targetDir, file) {
  return path.relative(targetDir, file).split(path.sep).join('/');
}

module.exports = {
  rollupIds,
  rollupUnreached,
  deriveSmoke,
  buildMarkdown,
  reportDir,
  toRel
};
