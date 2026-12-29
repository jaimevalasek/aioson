'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { readNoiseFileAndRecompute } = require('../neural-chain-noise-file');
const { contextDir, readFileSafe } = require('../preflight-engine');
const { runFeatureArchive, runFeatureSweep } = require('./feature-archive');
const { scanRuntimeRecoveryCandidates } = require('../runtime-recovery-scan');
const { resolveTargetDir } = require('../lib/project-root');
const { heavyEvidenceArtifacts } = require('../lib/evidence-artifacts');
const { triageFeatures, findingsOf } = require('../lib/feature-lifecycle');
const { canonicalStatus } = require('../lib/feature-registry');
const { storageHygieneItems } = require('../lib/storage-footprint');
const { staleObservations, unreadableStore } = require('../lib/observations');

const REVIEW_PREFIXES = new Set(['qa-report', 'security-findings']);
const GLOBAL_REVIEW_SLUGS = new Set(['project', 'test-coverage']);
const HYGIENE_RETENTION_FILE = 'hygiene-retention.md';
const RETAINABLE_REVIEW_STATUSES = new Set(['pass', 'pass_with_note', 'pass_with_warnings', 'approved']);
const COMPLETE_DEV_STATUSES = new Set([
  'complete',
  'completed',
  'dev_complete',
  'done',
  'qa_complete'
]);

const ARTIFACT_PREFIXES = [
  'implementation-plan',
  'security-findings',
  'sheldon-enrichment',
  'test-inventory',
  'requirements',
  'conformance',
  'scope-check',
  'design-doc',
  'qa-report',
  'readiness',
  'test-plan',
  // Before `spec`: first match wins, and `spec-analyze-{slug}.json` read as
  // `spec-{analyze-slug}` reported every analyzed feature as an orphan.
  'spec-analyze',
  'spec',
  'prd'
];

const ARTIFACT_EXT_RE = /\.(md|json|ya?ml)$/i;

function parseFrontmatter(content) {
  const match = String(content || '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const values = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (key) values[key] = value;
  }
  return values;
}

async function dirExists(dirPath) {
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function readFeatureRegistry(ctxDir) {
  const content = await readFileSafe(path.join(ctxDir, 'features.md'));
  const bySlug = new Map();
  const duplicates = [];
  if (!content) return { bySlug, duplicates };

  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\|\s*([a-z][a-z0-9-]*)\s*\|\s*([a-z_ -]+)\s*\|/i);
    if (!match) continue;
    const slug = match[1].trim().toLowerCase();
    if (slug === 'slug') continue;
    if (bySlug.has(slug)) {
      duplicates.push({
        path: '.aioson/context/features.md',
        slug,
        reason: `features.md contains more than one row for ${slug}`,
        suggested_action: 'keep one canonical row with the current status and dates'
      });
    }
    bySlug.set(slug, { slug, status: canonicalStatus(match[2]) || match[2].trim().toLowerCase() });
  }
  return { bySlug, duplicates };
}

async function readArchivedSlugs(ctxDir) {
  const content = await readFileSafe(path.join(ctxDir, 'done', 'MANIFEST.md'));
  const slugs = new Set();
  if (!content) return slugs;

  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\|\s*([a-z][a-z0-9-]*)\s*\|/i);
    if (!match) continue;
    const slug = match[1].trim().toLowerCase();
    if (slug !== 'slug') slugs.add(slug);
  }
  return slugs;
}

async function readRetainedArtifactPaths(ctxDir) {
  const content = await readFileSafe(path.join(ctxDir, HYGIENE_RETENTION_FILE));
  const retained = new Set();
  if (!content) return retained;

  for (const line of content.split(/\r?\n/)) {
    // Context artifacts, and heavy paths the owner keeps on purpose (disk_footprint).
    const match = line.match(/^\|\s*((?:\.aioson|researchs)\/[^|]+?)\s*\|/);
    if (match) retained.add(match[1].trim());
  }
  return retained;
}

function classifyArtifactName(fileName) {
  if (!ARTIFACT_EXT_RE.test(fileName)) return null;
  const base = fileName.replace(ARTIFACT_EXT_RE, '');
  for (const prefix of ARTIFACT_PREFIXES) {
    const marker = `${prefix}-`;
    if (!base.startsWith(marker)) continue;
    const slug = base.slice(marker.length).toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(slug)) return null;
    return {
      fileName,
      prefix,
      slug,
      kind: prefix.replace(/-/g, '_')
    };
  }
  return null;
}

async function summarizeArchivePlan(targetDir, slug) {
  try {
    const result = await runFeatureArchive({
      args: [targetDir],
      options: { feature: slug, 'dry-run': true, json: true },
      logger: null
    });
    if (!result || !result.ok) return { move_count: 0, dir_count: 0 };
    const moveCount = Array.isArray(result.move) ? result.move.length : 0;
    const dirCount = Array.isArray(result.dirs)
      ? result.dirs.filter((d) => d.action === 'move').length
      : 0;
    return { move_count: moveCount, dir_count: dirCount };
  } catch {
    return { move_count: 0, dir_count: 0 };
  }
}

async function scanDoneFeaturesPendingArchive(targetDir) {
  const sweep = await runFeatureSweep({
    args: [targetDir],
    options: { 'dry-run': true, json: true },
    logger: null
  });
  if (!sweep || !sweep.ok || !Array.isArray(sweep.pending)) return [];

  const items = [];
  for (const slug of sweep.pending) {
    // eslint-disable-next-line no-await-in-loop
    const plan = await summarizeArchivePlan(targetDir, slug);
    items.push({
      slug,
      path: '.aioson/context/features.md',
      reason: 'feature is closed (done or abandoned) but its files are still in the live context',
      suggested_command: `aioson feature:archive . --feature=${slug}`,
      ...plan
    });
  }
  return items;
}

// Open rows the context says are finished (QA passed) or forgotten (no
// activity past the threshold), and rows spelled so no reader sees them.
// `feature:triage` owns the measurement and the guarded cleanup.
async function scanFeatureLifecycle(targetDir) {
  const empty = { features_ready_to_close: [], features_awaiting_owner: [], stale_features: [], feature_status_aliases: [] };
  let triage;
  try {
    triage = await triageFeatures(targetDir);
  } catch {
    return empty;
  }
  if (!triage || !triage.ok) return empty;
  const item = (entry) => ({
    slug: entry.slug,
    path: '.aioson/context/features.md',
    status: entry.status,
    reason: entry.reason,
    decides: entry.decides,
    suggested_command: entry.commands[0],
    ...(entry.idle_days !== undefined ? { idle_days: entry.idle_days } : {})
  });
  return {
    features_ready_to_close: findingsOf(triage, 'ready_to_close').map(item),
    features_awaiting_owner: findingsOf(triage, 'awaiting_not_parked').map(item),
    stale_features: ['stale_open', 'stale_paused', 'stale_awaiting'].flatMap((kind) => findingsOf(triage, kind)).map(item),
    feature_status_aliases: findingsOf(triage, 'status_alias').map(item)
  };
}

async function scanStaleDevState(ctxDir, featureRegistry) {
  const relPath = '.aioson/context/dev-state.md';
  const content = await readFileSafe(path.join(ctxDir, 'dev-state.md'));
  if (!content) return [];

  const fm = parseFrontmatter(content);
  const activeFeature = String(fm.active_feature || '').trim().toLowerCase();
  const devStatus = String(fm.status || '').trim().toLowerCase();
  if (!activeFeature) return [];

  const registered = featureRegistry.get(activeFeature);
  const issues = [];
  if (COMPLETE_DEV_STATUSES.has(devStatus)) {
    issues.push({
      path: relPath,
      active_feature: activeFeature,
      status: devStatus,
      reason: 'dev-state points to a completed implementation state',
      suggested_action: 'clear or rewrite dev-state before the next @dev activation'
    });
  } else if (registered && registered.status !== 'in_progress' && registered.status !== 'paused') {
    issues.push({
      path: relPath,
      active_feature: activeFeature,
      status: devStatus || '(none)',
      feature_status: registered.status,
      reason: `features.md marks ${activeFeature} as ${registered.status}`,
      suggested_action: 'clear or rewrite dev-state so @dev does not resume a closed feature'
    });
  }

  return issues;
}

async function scanPendingChainNoises(ctxDir) {
  const noisesDir = path.join(ctxDir, 'noises');
  const entries = await fs.readdir(noisesDir, { withFileTypes: true }).catch(() => []);
  const pending = [];
  const staleResolved = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const fullPath = path.join(noisesDir, entry.name);
    let noise;
    try {
      noise = readNoiseFileAndRecompute({ path: fullPath });
    } catch (err) {
      pending.push({
        path: `.aioson/context/noises/${entry.name}`,
        slug: entry.name.replace(/\.md$/i, ''),
        pending_count: 0,
        resolved_count: 0,
        total_count: 0,
        frontmatter_ok: false,
        reason: `noise file could not be parsed: ${err && err.code ? err.code : 'read_error'}`,
        suggested_action: 'inspect this noise file manually before routing with @neo',
        items: []
      });
      continue;
    }
    if (!noise.exists) continue;
    if (noise.pendingCount === 0) {
      staleResolved.push({
        path: `.aioson/context/noises/${entry.name}`,
        slug: String((noise.frontmatter && noise.frontmatter.slug) || entry.name.replace(/\.md$/i, '')),
        resolved_count: noise.resolvedCount,
        total_count: noise.items.length,
        reason: 'neural chain file has no pending items but remains on disk',
        suggested_command: 'aioson chain:reconcile .'
      });
      continue;
    }

    const frontmatter = noise.frontmatter || {};
    pending.push({
      path: `.aioson/context/noises/${entry.name}`,
      slug: String(frontmatter.slug || entry.name.replace(/-\d{8}-\d{4}\.md$/i, '').replace(/\.md$/i, '')),
      pending_count: noise.pendingCount,
      resolved_count: noise.resolvedCount,
      total_count: noise.items.length,
      frontmatter_ok: noise.frontmatterOk,
      reason: 'neural chain impact audit has unchecked items',
      suggested_action: 'verify or fix each pending item, mark it - [x], then let the noise lifecycle delete it',
      items: noise.items
        .filter((item) => !item.checked)
        .slice(0, 20)
        .map((item) => ({
          target_path: item.target_path,
          marker: item.marker,
          reason: item.motivo
        }))
    });
  }

  return { pending, staleResolved };
}

async function scanStaleRuntimeSessions(targetDir, olderThan = '24h') {
  const scan = await scanRuntimeRecoveryCandidates(targetDir, { olderThan });
  return scan.recovered.map((item) => ({
    path: item.source === 'session_file' && item.sessionFile
      ? path.relative(targetDir, item.sessionFile).replace(/\\/g, '/')
      : `.aioson/runtime/aios.sqlite#${item.runKey || item.taskKey || 'runtime'}`,
    source: item.source,
    agent: item.agent,
    run_key: item.runKey,
    task_key: item.taskKey,
    started_at: item.startedAt,
    reason: `runtime ${item.source} remained active beyond ${olderThan}`,
    suggested_command: `aioson agent:recover . --older-than=${olderThan}`
  }));
}

function summarizeSecurityFindings(data) {
  if (!data || typeof data !== 'object') {
    return {
      status: 'invalid',
      findings: 0,
      open: 0,
      blockers: []
    };
  }
  const findings = Array.isArray(data && data.findings) ? data.findings : [];
  const open = findings.filter((f) => f.status === 'open' || f.status === 'needs_validation');
  const blockers = open.filter(
    (f) =>
      f.recommended_gate_status === 'block' &&
      (f.severity === 'high' || f.severity === 'critical')
  );
  let status = 'resolved';
  if (blockers.length > 0) status = 'blocking';
  else if (open.length > 0) status = 'needs_review';
  return {
    status,
    findings: findings.length,
    open: open.length,
    blockers: blockers.map((f) => f.id || f.finding_id || 'unknown-finding')
  };
}

async function scanReviewArtifacts(ctxDir, artifact, featureRegistry) {
  if (!REVIEW_PREFIXES.has(artifact.prefix)) return null;
  if (featureRegistry.has(artifact.slug) || GLOBAL_REVIEW_SLUGS.has(artifact.slug)) return null;

  const relPath = `.aioson/context/${artifact.fileName}`;
  const fullPath = path.join(ctxDir, artifact.fileName);
  if (artifact.prefix === 'security-findings') {
    const summary = summarizeSecurityFindings(await readJsonSafe(fullPath));
    return {
      path: relPath,
      slug: artifact.slug,
      kind: artifact.kind,
      reason: 'review artifact is not attached to a registered feature',
      suggested_action: summary.status === 'blocking'
        ? 'route to @dev/@pentester before any archival decision'
        : summary.status === 'invalid'
          ? 'repair or discard the malformed artifact after user review'
          : 'ask the user whether to keep as active evidence or archive as historical context',
      ...summary
    };
  }

  const content = await readFileSafe(fullPath);
  const fm = parseFrontmatter(content);
  return {
    path: relPath,
    slug: artifact.slug,
    kind: artifact.kind,
    status: String(fm.verdict || fm.status || 'unknown').toLowerCase(),
    reason: 'review artifact is not attached to a registered feature',
    suggested_action: 'ask the user whether to keep as active evidence or archive as historical context'
  };
}

function canRetainReviewArtifact(review) {
  if (review.kind === 'security_findings') return review.status === 'resolved';
  return RETAINABLE_REVIEW_STATUSES.has(review.status);
}

function classifyOrphanArtifact(artifact, featureRegistry, archivedSlugs, pendingArchiveSlugs) {
  if (REVIEW_PREFIXES.has(artifact.prefix)) return null;
  if (pendingArchiveSlugs.has(artifact.slug)) return null;

  const registered = featureRegistry.get(artifact.slug);
  if (!registered) {
    return {
      path: `.aioson/context/${artifact.fileName}`,
      slug: artifact.slug,
      kind: artifact.kind,
      reason: 'slug artifact has no row in features.md',
      suggested_action: 'review ownership; register the feature, archive manually, or keep as project-level context'
    };
  }

  if (registered.status === 'done' && archivedSlugs.has(artifact.slug)) {
    return {
      path: `.aioson/context/${artifact.fileName}`,
      slug: artifact.slug,
      kind: artifact.kind,
      reason: 'feature is already archived but root artifact still exists',
      suggested_action: `run a targeted review before moving this artifact into .aioson/context/done/${artifact.slug}/`
    };
  }

  return null;
}

async function scanRootArtifacts(ctxDir, featureRegistry, archivedSlugs, pendingArchiveSlugs, retainedPaths) {
  const entries = await fs.readdir(ctxDir, { withFileTypes: true }).catch(() => []);
  const reviewArtifacts = [];
  const orphanSlugArtifacts = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const artifact = classifyArtifactName(entry.name);
    if (!artifact) continue;

    // eslint-disable-next-line no-await-in-loop
    const review = await scanReviewArtifacts(ctxDir, artifact, featureRegistry);
    if (review) {
      if (!retainedPaths.has(review.path) || !canRetainReviewArtifact(review)) {
        reviewArtifacts.push(review);
      }
      continue;
    }

    const orphan = classifyOrphanArtifact(artifact, featureRegistry, archivedSlugs, pendingArchiveSlugs);
    if (orphan && !retainedPaths.has(orphan.path)) orphanSlugArtifacts.push(orphan);
  }

  return { reviewArtifacts, orphanSlugArtifacts };
}

function buildSummary(buckets) {
  const counts = {};
  let total = 0;
  for (const [key, items] of Object.entries(buckets)) {
    counts[key] = items.length;
    total += items.length;
  }
  return {
    status: total === 0 ? 'clean' : 'attention',
    total,
    counts
  };
}

async function runHygieneScan({ args = [], options = {}, logger }) {
  const targetDir = resolveTargetDir(args);
  const jsonOut = Boolean(options.json);
  const ctxDir = contextDir(targetDir);

  if (!(await dirExists(ctxDir))) {
    const out = { ok: false, reason: 'no_context_dir' };
    if (!jsonOut && logger) logger.log('.aioson/context/ not found. Run aioson setup first.');
    return out;
  }

  const featureRegistryResult = await readFeatureRegistry(ctxDir);
  const featureRegistry = featureRegistryResult.bySlug;
  const archivedSlugs = await readArchivedSlugs(ctxDir);
  const retainedPaths = await readRetainedArtifactPaths(ctxDir);
  const doneFeaturesPendingArchive = await scanDoneFeaturesPendingArchive(targetDir);
  const pendingArchiveSlugs = new Set(doneFeaturesPendingArchive.map((item) => item.slug));
  const staleStateFiles = await scanStaleDevState(ctxDir, featureRegistry);
  const chainNoises = await scanPendingChainNoises(ctxDir);
  const staleRuntimeSessions = await scanStaleRuntimeSessions(
    targetDir,
    options['older-than'] || options.olderThan || '24h'
  );
  const { reviewArtifacts, orphanSlugArtifacts } = await scanRootArtifacts(
    ctxDir, featureRegistry, archivedSlugs, pendingArchiveSlugs, retainedPaths
  );
  // Regenerable browser evidence (captures, walkthrough snapshots) that is
  // either orphaned by its latest report or heavy enough to weigh on the tree.
  const evidenceArtifacts = heavyEvidenceArtifacts(targetDir);
  const lifecycle = await scanFeatureLifecycle(targetDir);
  // aioson's own disk footprint: retention past due, oversized logs, and heavy
  // paths aioson cannot regenerate that the owner has not chosen to keep.
  const diskFootprint = storageHygieneItems(targetDir, retainedPaths);
  // Observations nobody settled: a cracked tile reported a month ago and
  // still open is the owner's to plan or dismiss, not the hub's to keep.
  const staleObservationItems = await staleObservations(targetDir).catch(() => []);
  // A store no surface can read shows "no observation" everywhere: name it.
  const unreadableObservationStore = await unreadableStore(targetDir).catch(() => []);

  const buckets = {
    pending_chain_noises: chainNoises.pending,
    stale_resolved_chain_noises: chainNoises.staleResolved,
    stale_runtime_sessions: staleRuntimeSessions,
    duplicate_feature_rows: featureRegistryResult.duplicates,
    done_features_pending_archive: doneFeaturesPendingArchive,
    ...lifecycle,
    stale_state_files: staleStateFiles,
    on_demand_review_artifacts: reviewArtifacts,
    orphan_slug_artifacts: orphanSlugArtifacts,
    heavy_evidence_artifacts: evidenceArtifacts,
    disk_footprint: diskFootprint,
    stale_observations: staleObservationItems,
    unreadable_observations: unreadableObservationStore
  };
  const result = {
    ok: true,
    readonly: true,
    targetDir,
    summary: buildSummary(buckets),
    buckets
  };

  if (!jsonOut && logger) logScan(logger, result);
  return result;
}

function logScan(logger, result) {
  logger.log(`hygiene:scan — ${result.summary.status} (${result.summary.total} item(s))`);
  for (const [bucket, items] of Object.entries(result.buckets)) {
    if (items.length === 0) continue;
    logger.log(`  ${bucket}: ${items.length}`);
    for (const item of items.slice(0, 10)) {
      // Registry-level items all live in features.md; the slug is what tells them apart.
      const label = item.slug && item.path === '.aioson/context/features.md' ? item.slug : (item.path || item.slug);
      logger.log(`    - ${label}: ${item.reason}`);
    }
  }
}

module.exports = {
  classifyArtifactName,
  runHygieneScan
};
