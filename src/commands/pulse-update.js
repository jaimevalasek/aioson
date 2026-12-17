'use strict';

/**
 * aioson pulse:update — update project-pulse.md at session end.
 *
 * Replaces the manual project-pulse.md editing block in 7+ agents.
 * Keeps last 3 recent activity entries.
 *
 * Usage:
 *   aioson pulse:update . --agent=dev --feature=checkout --gate="Gate C: approved" \
 *     --action="Implemented payment webhook handler" --next="Continue with phase 4"
 *   aioson pulse:update . --agent=qa --verdict=PASS --feature=checkout
 *   aioson pulse:update . --feature=checkout   # moves only active_feature
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const { contextDir, readFileSafe, parseFrontmatter, parseFeaturesMap } = require('../preflight-engine');
const { resolveTargetDir, resolveProjectRootOrSelf } = require('../lib/project-root');
const { isNone, laneFeature } = require('./feature-current');
const { otherActiveFronts, describeFront, frontsLine } = require('../lib/open-fronts');
const { readSessionFeature } = require('../lib/session-feature');

function nowDate() {
  return new Date().toISOString().slice(0, 10);
}

// The workflow binding follows project-pulse.md `active_feature` only for a
// feature in_progress in features.md (detectWorkflowMode). A pulse naming
// anything else moves feature:current and leaves the binding where it was —
// no command could move it, and none said why.
async function inspectWorkflowBinding(targetDir, slug) {
  if (!slug || isNone(slug)) return null;
  const features = parseFeaturesMap(await readFileSafe(path.join(contextDir(targetDir), 'features.md')));
  const status = features.has(slug) ? features.get(slug) : null;
  if (status === 'in_progress') return { follows: true, feature_status: status };
  if (status === 'awaiting_validation') {
    return {
      follows: false,
      feature_status: status,
      warning: `${slug} is awaiting the owner's validation, so no workflow stage runs on it — reopen it with \`aioson feature:triage . --resume=${slug}\` to keep working on it`
    };
  }
  return {
    follows: false,
    feature_status: status,
    warning: status
      ? `${slug} is "${status}" in features.md, not in_progress — feature:current follows the pulse, but the workflow binding does not until its row is in_progress`
      : `${slug} is not listed in features.md — feature:current follows the pulse, but the workflow binding only follows a feature in_progress there`
  };
}

// The pulse is one per project. Moving `active_feature` off a feature another
// session of this folder is still on — a host chat or a live session (every
// Play tab) — takes nothing from it (each answers from its own record,
// src/lib/open-fronts.js), but both are told the folder is shared.
function frontLeftOnPrevious(fronts, previous, slug) {
  if (!previous || isNone(previous) || previous === slug) return null;
  return fronts.find((front) => front.feature === previous) || null;
}

function logFrontLeft(logger, other, slug) {
  if (!other) return;
  logger.log(`  note: ${other.feature} stays the front of ${describeFront(other)} on this folder — that session keeps its own feature; this one is on ${slug}.`);
}

// The feature of the session or chat running this command, or null.
async function writerFeature(targetDir, env) {
  const own = await readSessionFeature(targetDir, env).catch(() => null);
  return (own && own.feature) || laneFeature(env) || null;
}

// The `other_chat` field stays for readers of the earlier shape; `other_front` names a live session too.
function frontFields(other) {
  if (!other) return {};
  return {
    other_front: { kind: other.kind, feature: other.feature, agent: other.agent || null, hosts: other.hosts || [], minutes_ago: other.minutes_ago },
    ...(other.kind === 'chat' ? { other_chat: { feature: other.feature, hosts: other.hosts, minutes_ago: other.minutes_ago } } : {})
  };
}

// A raw reader of the pulse (a kernel's first read, a `head -60`) took
// `active_feature` for its own while another Play tab had written it. With
// other fronts open, the pulse says so in the frontmatter and in the Status
// list; with none, both lines go away and the file is as it always was.
const OPEN_FRONTS_STATUS = /^- \*\*Open fronts:\*\* .*(?:\r?\n|$)/m;

function openFrontsValue(own, fronts) {
  return [own, ...fronts.map((front) => front.feature)].filter((slug, index, all) => slug && !isNone(slug) && all.indexOf(slug) === index).join(', ');
}

function openFrontsStatus(own, fronts) {
  const ownPart = own && !isNone(own) ? `${own} (the session that wrote this pulse); ` : '';
  return `- **Open fronts:** ${ownPart}${frontsLine(fronts)} — several sessions work in this folder: each one's own feature is \`aioson feature:current .\`, not \`active_feature\` (the last session to write).`;
}

/** The pulse text with the open-fronts lines set for `fronts` (or removed when there are none). */
function withOpenFronts(content, own, fronts) {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!frontmatter) return content;
  const eol = frontmatter[0].includes('\r\n') ? '\r\n' : '\n';
  const lines = frontmatter[1].split(/\r?\n/).filter((line) => !/^open_fronts\s*:/.test(line));
  if (fronts.length > 0) {
    const at = lines.findIndex((line) => /^active_feature\s*:/.test(line));
    lines.splice(at === -1 ? lines.length : at + 1, 0, `open_fronts: "${openFrontsValue(own, fronts)}"`);
  }
  let body = content.slice(frontmatter[0].length).replace(OPEN_FRONTS_STATUS, '');
  if (fronts.length > 0) {
    const status = openFrontsStatus(own, fronts);
    if (/^- \*\*Active feature:\*\* .*$/m.test(body)) body = body.replace(/^(- \*\*Active feature:\*\* .*)$/m, `$1${eol}${status}`);
    else if (/^## Status\s*$/m.test(body)) body = body.replace(/^(## Status\s*)$/m, `$1${eol}${eol}${status}`);
    else body = `${eol}${status}${eol}${body}`;
  }
  return `---${eol}${lines.join(eol)}${eol}---${body}`;
}

// The pulse text with `active_feature` set to `slug` in the frontmatter and the
// Status line; a pulse without frontmatter gets one in front of its text.
function pulseWithActiveFeature(existing, slug) {
  const frontmatter = existing ? existing.match(/^---\r?\n([\s\S]*?)\r?\n---/) : null;
  if (!frontmatter) return `---\nlast_updated: ${nowDate()}\nactive_feature: ${slug}\n---\n\n${existing || '# Project Pulse\n'}`;
  const eol = frontmatter[0].includes('\r\n') ? '\r\n' : '\n';
  const lines = frontmatter[1].split(/\r?\n/);
  const index = lines.findIndex((line) => /^active_feature\s*:/.test(line));
  if (index === -1) lines.push(`active_feature: ${slug}`);
  else lines[index] = `active_feature: ${slug}`;
  return `---${eol}${lines.join(eol)}${eol}---${existing.slice(frontmatter[0].length)}`
    .replace(/^(- \*\*Active feature:\*\* ).*$/m, (_line, label) => `${label}${slug}`);
}

// `aioson pulse:update . --feature=<slug>` is the command the workflow's
// binding-mismatch error prints, and it died on `--agent is required` (exit
// 1, pulse unchanged). The agent belongs to the session record (last_agent,
// the activity line, active_work); moving the registry needs none of it, so
// --feature alone rewrites active_feature (and its Status line) and keeps
// everything else as it was.
async function moveActiveFeature(targetDir, slug, options, logger, env) {
  const pulsePath = path.join(contextDir(targetDir), 'project-pulse.md');
  const existing = await readFileSafe(pulsePath);
  const previous = existing ? parseFrontmatter(existing).active_feature || null : null;
  const fronts = await otherActiveFronts(targetDir, { env }).catch(() => []);
  const content = withOpenFronts(pulseWithActiveFeature(existing, slug), slug, fronts);
  await fs.mkdir(path.dirname(pulsePath), { recursive: true });
  await fs.writeFile(pulsePath, content, 'utf8');

  const binding = await inspectWorkflowBinding(targetDir, slug);
  const other = frontLeftOnPrevious(fronts, previous, slug);
  const result = {
    ok: true,
    path: path.relative(targetDir, pulsePath),
    active_feature: slug,
    previous_active_feature: previous,
    workflow_binding: binding,
    open_fronts: fronts.map((front) => front.feature),
    ...frontFields(other)
  };
  if (options.json) return result;
  logger.log(`Project pulse: active_feature → ${slug}${previous && previous !== slug ? ` (was ${previous})` : ''}`);
  logFrontLeft(logger, other, slug);
  if (binding && binding.follows) logger.log('  workflow binding: follows on the next workflow:next / workflow:status (the previous feature\'s progress is archived, and restored on return)');
  if (binding && !binding.follows) logger.log(`  warning: ${binding.warning}`);
  return result;
}

function lastGateLines(gate, slug, previous) {
  const value = gate || previous.last_gate;
  if (!value) return [];
  const owner = gate ? slug : previous.last_gate_feature;
  return [`last_gate: ${value}`, ...(owner ? [`last_gate_feature: ${owner}`] : [])];
}

async function runPulseUpdate({ args, options = {}, logger, env = process.env }) {
  const targetDir = resolveProjectRootOrSelf(resolveTargetDir(args)); // from a subfolder too
  const agent = options.agent ? String(options.agent) : null;
  const slug = options.feature ? String(options.feature) : null;
  const gate = options.gate ? String(options.gate) : null;
  const action = options.action ? String(options.action) : null;
  const next = options.next ? String(options.next) : null;
  const phase = options.phase ? String(options.phase) : null;
  const verdict = options.verdict ? String(options.verdict).toUpperCase() : null;

  if (!agent) {
    if (slug && options.feature !== true && !gate && !action && !next && !phase && !verdict) {
      return moveActiveFeature(targetDir, slug.trim(), options, logger, env);
    }
    if (options.json) return { ok: false, reason: 'missing_agent' };
    logger.log('--agent is required to record a session (--gate/--action/--next/--phase/--verdict). Example: aioson pulse:update . --agent=dev --feature=checkout — to move only the active feature: aioson pulse:update . --feature=<slug>');
    return { ok: false };
  }

  const pulsePath = path.join(contextDir(targetDir), 'project-pulse.md');
  const existing = await readFileSafe(pulsePath);

  // Parse existing frontmatter
  const fm = existing ? parseFrontmatter(existing) : {};

  // Extract existing recent_activity lines (keep last 2 to add 1 new = 3 total)
  const existingActivities = [];
  if (existing) {
    const activityMatch = existing.match(/## Recent Activity\r?\n([\s\S]*?)(?=\r?\n##|\s*$)/);
    if (activityMatch) {
      const lines = activityMatch[1].split(/\r?\n/).filter((l) => l.trim().startsWith('-'));
      existingActivities.push(...lines.slice(-2));
    }
  }

  // Build new activity line
  const today = nowDate();
  let activityLine = `- ${today} @${agent}`;
  if (slug) activityLine += ` → ${slug}`;
  if (phase) activityLine += ` phase ${phase}`;
  if (gate) activityLine += ` (${gate})`;
  if (verdict) activityLine += ` VERDICT: ${verdict}`;
  if (action) activityLine += `: ${action}`;

  const recentActivities = [...existingActivities, activityLine];

  // Build active work entry
  let activeWork = fm.active_work || '';
  if (slug) {
    const phaseStr = phase ? ` → phase ${phase}` : '';
    const statusStr = verdict ? (verdict === 'PASS' ? 'done' : 'in_progress') : 'in_progress';
    activeWork = `${slug}${phaseStr} → @${agent} → ${statusStr}`;
  }

  // Build next recommendation
  const nextRec = next || fm.next_recommendation || '';

  // Write pulse file
  const lines = [
    '---',
    `last_updated: ${today}`,
    `last_agent: ${agent}`,
    ...lastGateLines(gate, slug, fm),
    slug ? `active_feature: ${slug}` : (fm.active_feature ? `active_feature: ${fm.active_feature}` : null),
    activeWork ? `active_work: "${activeWork}"` : null,
    'blockers: none',
    nextRec ? `next_recommendation: "${nextRec}"` : null,
    '---',
    '',
    '# Project Pulse',
    '',
    '## Status',
    '',
    `- **Last agent:** @${agent}`,
    gate ? `- **Last gate:** ${gate}` : null,
    slug ? `- **Active feature:** ${slug}` : null,
    activeWork ? `- **Active work:** ${activeWork}` : null,
    nextRec ? `- **Next:** ${nextRec}` : null,
    '',
    '## Recent Activity',
    '',
    ...recentActivities,
    ''
  ].filter((l) => l !== null);

  const fronts = await otherActiveFronts(targetDir, { env }).catch(() => []);
  // "The session that wrote this pulse" is on the feature it named, else on
  // its own one — never on `active_feature` as found: a session with no
  // feature of its own that records its end keeps the pulse's feature, which
  // may be another tab's front, and said it was the writer's.
  const own = slug || (fronts.length > 0 ? await writerFeature(targetDir, env) : null);
  await fs.mkdir(path.dirname(pulsePath), { recursive: true });
  await fs.writeFile(pulsePath, withOpenFronts(lines.join('\n'), own, fronts), 'utf8');

  const binding = await inspectWorkflowBinding(targetDir, slug);
  const other = slug ? frontLeftOnPrevious(fronts, fm.active_feature, slug) : null;
  const result = {
    ok: true,
    path: path.relative(targetDir, pulsePath),
    last_agent: agent,
    last_gate: gate,
    active_feature: slug,
    active_work: activeWork,
    next_recommendation: nextRec,
    workflow_binding: binding,
    open_fronts: fronts.map((front) => front.feature),
    ...frontFields(other)
  };

  if (!options.json) printSessionRecord(logger, result, next);
  return result;
}

function printSessionRecord(logger, result, next) {
  const binding = result.workflow_binding;
  logger.log('Project pulse updated:');
  logger.log(`  last_agent: ${result.last_agent}`);
  if (result.last_gate) logger.log(`  last_gate: ${result.last_gate}`);
  if (result.active_feature) logger.log(`  active_work: ${result.active_work}`);
  logFrontLeft(logger, result.other_front, result.active_feature);
  logger.log(`  Recent activity: +1 entry (kept last 3)`);
  if (next) logger.log(`  Next: ${next}`);
  // A session record routinely names a feature before its features.md row
  // exists (briefing, project-level work); the warning is for a listed
  // feature the binding will not follow.
  if (binding && !binding.follows && binding.feature_status) logger.log(`  warning: ${binding.warning}`);
}

module.exports = { runPulseUpdate };
