'use strict';

// GitHub Actions annotations for the CI steps whose logs need a login to read.
// Check-run annotations are public, so a failing test or a static finding is
// readable from the run page or the API by anyone, without the log.
//
//   node --test --test-reporter=./scripts/testing/github-annotations.js ...
//     (a node:test reporter: one ::error per failing test)
//   node scripts/testing/github-annotations.js quality <audit.json>
//     (one ::error per static finding newer than the baseline)
//
// GitHub keeps 10 error annotations per step, so both print at most nine plus
// one that counts the rest; the step summary lists everything.

const fs = require('node:fs');
const path = require('node:path');
const { describeMetricGrowth } = require('../../src/lib/quality/result');

const PER_STEP = 10;
const SUMMARY_LINES = 400;
const SEVERITY_ORDER = ['critical', 'high', 'medium', 'advisory'];

function escapeData(value) {
  return String(value ?? '').replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function escapeProperty(value) {
  return escapeData(value).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function formatAnnotation({ file, line, title, message }) {
  const props = [];
  if (file) props.push(`file=${escapeProperty(file)}`);
  if (line) props.push(`line=${escapeProperty(line)}`);
  if (title) props.push(`title=${escapeProperty(title)}`);
  return `::error ${props.join(',')}::${escapeData(message)}`.replace('::error ::', '::error::');
}

function relativeFile(file, cwd = process.cwd()) {
  if (!file) return null;
  const local = String(file).replace(/^file:\/\//, '');
  const rel = path.isAbsolute(local) ? path.relative(cwd, local) : local;
  return rel.split(path.sep).join('/');
}

function moreAnnotation(rest, noun) {
  return { title: `${rest} more ${noun}`, message: `${rest} more ${noun} not annotated here (GitHub keeps ${PER_STEP} per step); see the step summary or the log.` };
}

function capped(annotations, noun, limit = PER_STEP) {
  if (annotations.length <= limit) return annotations;
  const shown = annotations.slice(0, limit - 1);
  return [...shown, moreAnnotation(annotations.length - shown.length, noun)];
}

// ── node:test failures ──────────────────────────────────────────────────────

function errorMessage(error) {
  const cause = error && error.cause && typeof error.cause === 'object' ? error.cause : error;
  const text = cause && (cause.message || String(cause));
  return String(text || 'test failed').split('\n').slice(0, 12).join('\n');
}

// A parent fails when a subtest fails; only the leaf carries the cause.
function testFailureAnnotation(data, cwd) {
  const error = data && data.details && data.details.error;
  if (error && error.failureType === 'subtestsFailed') return null;
  return {
    file: relativeFile(data.file, cwd),
    line: data.line || null,
    title: `test failed: ${data.name}`,
    message: errorMessage(error)
  };
}

// Each failure is written when it happens, never kept for the end: `npm test`
// passes --test-force-exit, and with a second reporter on stdout (spec, as in
// CI) the process ended before this reporter's last chunk, so a red run carried
// no annotation and no summary line at all. Only the "N more" line, which
// needs the total, is left for the end.
async function* githubTestReporter(source) {
  let count = 0;
  let held = null;
  for await (const event of source) {
    if (event.type !== 'test:fail') continue;
    const annotation = testFailureAnnotation(event.data);
    if (!annotation) continue;
    count += 1;
    if (count <= SUMMARY_LINES) appendStepSummary(count === 1 ? ['### Failing tests', ''] : [], annotation);
    if (count < PER_STEP) yield `${formatAnnotation(annotation)}\n`;
    else if (count === PER_STEP) held = annotation;
  }
  const last = count > PER_STEP ? moreAnnotation(count - (PER_STEP - 1), 'failing tests') : held;
  if (last) yield `${formatAnnotation(last)}\n`;
}

function appendStepSummary(head, failure) {
  const where = `${failure.file || '?'}${failure.line ? `:${failure.line}` : ''}`;
  writeStepSummary([...head, `- \`${where}\` ${failure.title.replace(/^test failed: /, '')}`], 1);
}

// ── quality:static findings ─────────────────────────────────────────────────

function qualityFindingAnnotation(finding) {
  const growth = describeMetricGrowth(finding);
  const subject = [finding.rule, finding.symbol].filter(Boolean).join(' ');
  return {
    file: finding.path || null,
    line: finding.line || null,
    title: `${finding.severity} ${subject}`.trim(),
    message: growth
      ? `${finding.symbol || finding.message} grew past the quality baseline: ${growth}.`
      : `${finding.message} is newer than the quality baseline. ${finding.action || ''}`.trim()
  };
}

function qualityAnnotations(audit) {
  const fresh = (audit && Array.isArray(audit.findings) ? audit.findings : [])
    .filter((finding) => finding.classification === 'new')
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  if (fresh.length === 0) return [];
  const byRule = new Map();
  for (const finding of fresh) byRule.set(finding.rule || finding.category, (byRule.get(finding.rule || finding.category) || 0) + 1);
  const counts = [...byRule.entries()].sort((a, b) => b[1] - a[1]).map(([rule, n]) => `${n} ${rule}`).join(', ');
  const head = { title: `quality:static: ${fresh.length} findings newer than the baseline`, message: `${counts}. Fix them, or review and record them in the baseline as .quality/README.md describes.` };
  return [head, ...capped(fresh.map(qualityFindingAnnotation), 'static findings', PER_STEP - 1)];
}

function writeStepSummary(lines, count) {
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (!target || count === 0) return;
  try { fs.appendFileSync(target, `${lines.slice(0, SUMMARY_LINES).join('\n')}\n`); } catch { /* the annotations already carry the verdict */ }
}

function runQualityAnnotations(auditPath) {
  let audit;
  try { audit = JSON.parse(fs.readFileSync(auditPath, 'utf8')); } catch { return 0; }
  const annotations = qualityAnnotations(audit);
  for (const annotation of annotations) process.stdout.write(`${formatAnnotation(annotation)}\n`);
  const fresh = (audit.findings || []).filter((finding) => finding.classification === 'new');
  writeStepSummary(['### Static findings newer than the baseline', '', '| severity | rule | where | detail |', '|---|---|---|---|',
    ...fresh.map((f) => `| ${f.severity} | ${f.rule} | \`${f.path}:${f.line || ''}\` | ${(f.symbol || '')} ${describeMetricGrowth(f)} |`)], fresh.length);
  return annotations.length;
}

if (require.main === module) {
  const [mode, file] = process.argv.slice(2);
  if (mode !== 'quality' || !file) {
    process.stderr.write('Usage: node scripts/testing/github-annotations.js quality <audit.json>\n');
    process.exitCode = 1;
  } else {
    runQualityAnnotations(file);
  }
}

module.exports = githubTestReporter;
module.exports.formatAnnotation = formatAnnotation;
module.exports.testFailureAnnotation = testFailureAnnotation;
module.exports.qualityAnnotations = qualityAnnotations;
