'use strict';

const crypto = require('node:crypto');
const { resolveChatIdentity } = require('../lib/chat-session');
const { matchesExceptVersion } = require('../lib/context-version-stamp');

const {
  PACKET_SCHEMA_VERSION,
  REPORT_SCHEMA_VERSION,
  ASSURANCE_AXES,
  MAX_REPORT_BYTES,
  MAX_SOURCE_BYTES,
  sha256Canonical,
  containsAnchor,
  usesLensChecks,
  validateReviewPacket,
  validateReviewReport
} = require('./contracts');
const {
  REVIEW_AGENTS,
  REVIEW_PROFILES,
  resolveProfilePaths
} = require('./profiles');
const {
  ReviewStorageError,
  atomicWriteImmutable,
  draftRelativePath,
  hashSecureFile,
  isCanonicalName,
  listCanonicalJsonFiles,
  packetRelativePath,
  readSecureFile,
  readSecureJson,
  reportRelativePath,
  resolveSecureFile,
  reviewStorageDirectories
} = require('./storage');
const { validateFeatureSlug } = require('../verification/path-policy');

class ReviewEngineError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = 'ReviewEngineError';
    this.reason = reason;
    this.details = details;
  }
}

function engineError(reason, details) {
  return new ReviewEngineError(reason, details);
}

function validateInputs(featureSlug, agent, { agentRequired = true } = {}) {
  const feature = validateFeatureSlug(featureSlug);
  if (!feature.ok) throw engineError(feature.reason, { feature_slug: featureSlug || null });
  if (!agentRequired) return { feature_slug: feature.feature_slug };
  // Retired ids resolve to the agent that absorbed their review profile.
  const { canonicalAgentId } = require('../agents');
  const normalizedAgent = canonicalAgentId(String(agent || '').trim().toLowerCase());
  if (!normalizedAgent) throw engineError('missing_agent');
  if (!REVIEW_AGENTS.includes(normalizedAgent)) {
    throw engineError('invalid_agent', { agent: normalizedAgent, allowed_agents: REVIEW_AGENTS });
  }
  return { feature_slug: feature.feature_slug, agent: normalizedAgent };
}

function isMissingFile(error) {
  return error instanceof ReviewStorageError && error.reason === 'file_not_found';
}

function canonicalJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function packetIdentity(packet) {
  return {
    schema_version: packet.schema_version,
    feature_slug: packet.feature_slug,
    agent: packet.agent,
    profile: packet.profile,
    review_mode: packet.review_mode,
    artifact: packet.artifact,
    authorities: packet.authorities,
    reference_path: packet.reference_path,
    challenge_lenses: packet.challenge_lenses,
    max_passes: packet.max_passes
  };
}

function packetIdFor(identity) {
  return `sha256:${sha256Canonical(identity)}`;
}

function reportHashFor(report) {
  return sha256Canonical(report);
}

function equalJson(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function resolveArtifact(rootDir, profile, explicitPath) {
  if (explicitPath) return hashSecureFile(rootDir, explicitPath, { maxBytes: MAX_SOURCE_BYTES });
  const matches = [];
  for (const candidate of profile.default_artifacts) {
    try {
      matches.push(await hashSecureFile(rootDir, candidate, { maxBytes: MAX_SOURCE_BYTES }));
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
  }
  if (matches.length === 0) {
    throw engineError('default_artifact_not_found', { candidates: profile.default_artifacts });
  }
  if (matches.length > 1) {
    throw engineError('ambiguous_default_artifact', { candidates: matches.map((item) => item.path) });
  }
  return matches[0];
}

async function collectAuthorities(rootDir, profile, artifactPath) {
  const authorities = [];
  const context = [];
  const missing = [];
  const missingContext = [];
  const seen = new Set([artifactPath]);
  for (const candidate of profile.authority_candidates) {
    if (seen.has(candidate.path)) continue;
    const soft = candidate.freshness === 'soft';
    try {
      const hashed = await hashSecureFile(rootDir, candidate.path, { maxBytes: MAX_SOURCE_BYTES });
      if (seen.has(hashed.path)) continue;
      seen.add(hashed.path);
      const source = {
        kind: candidate.kind,
        path: hashed.path,
        sha256: hashed.sha256,
        bytes: hashed.bytes
      };
      (soft ? context : authorities).push(source);
    } catch (error) {
      if (isMissingFile(error)) {
        (soft ? missingContext : missing).push({ kind: candidate.kind, path: candidate.path });
        continue;
      }
      throw error;
    }
  }
  return { authorities, context, missing, missing_context: missingContext };
}

function buildReportTemplate(packet) {
  const evidence = [{
    type: 'artifact',
    path: packet.artifact.path,
    detail: 'Primary artifact prepared for bounded review.'
  }];
  const template = {
    schema_version: REPORT_SCHEMA_VERSION,
    packet_id: packet.packet_id,
    feature_slug: packet.feature_slug,
    agent: packet.agent,
    profile: packet.profile,
    review_mode: packet.review_mode,
    artifact: { path: packet.artifact.path, sha256: packet.artifact.sha256 },
    passes_completed: 2,
    review_status: 'unverified',
    summary: 'Complete the evidence review before promotion.',
    findings: [{
      id: 'REVIEW-DRAFT-001',
      lens: packet.challenge_lenses[0],
      status: 'open',
      severity: 'warning',
      description: 'The bounded review has not been completed.',
      evidence,
      impact: 'Coverage and residual risk are not yet verified.',
      recommendation: 'Complete both review passes and replace this draft finding.',
      alternatives: [],
      confidence: 'low',
      owner: packet.agent,
      residual_risk: 'Unverified until the report is completed.'
    }],
    completed_at: packet.prepared_at
  };
  if (packet.profile === 'delivery-assurance') {
    template.assurance = Object.fromEntries(ASSURANCE_AXES.map((axis) => [axis, {
      status: 'unverified',
      evidence,
      residual_risk: `${axis} remains unverified.`
    }]));
  }
  if (usesLensChecks(packet.profile)) {
    template.lens_checks = Object.fromEntries(packet.challenge_lenses.map((lens) => [lens, { status: 'unverified' }]));
  }
  return template;
}

function assertPacketContract(packet, expectedPath) {
  const validation = validateReviewPacket(packet);
  if (!validation.ok) throw engineError('invalid_packet', { errors: validation.errors });
  if (packetIdFor(packetIdentity(packet)) !== packet.packet_id) throw engineError('packet_id_mismatch');
  if (expectedPath && !isCanonicalName(packetRelativePath, expectedPath, packet.feature_slug, packet.agent, packet.packet_id)) {
    throw engineError('packet_path_mismatch');
  }
  const profile = resolveProfilePaths(packet.agent, packet.feature_slug);
  if (!profile || packet.profile !== profile.profile || packet.review_mode !== profile.review_mode) {
    throw engineError('packet_profile_mismatch');
  }
  if (packet.reference_path !== profile.reference_path || !equalJson(packet.challenge_lenses, profile.challenge_lenses)) {
    throw engineError('packet_profile_stale');
  }
  return profile;
}

// The authorities a packet was bound to, against the files now. The version
// stamp of project.context.md is the CLI's bookkeeping: `aioson update` moves
// it, and no review judged it. Any other difference is a real change.
async function sameAuthorities(rootDir, current, bound) {
  if (current.length !== bound.length) return false;
  for (const [index, source] of current.entries()) {
    const before = bound[index];
    if (equalJson(source, before)) continue;
    if (source.kind !== 'project-context' || before.kind !== source.kind || before.path !== source.path) return false;
    const file = await readSecureFile(rootDir, source.path, { maxBytes: MAX_SOURCE_BYTES });
    if (file.sha256 !== source.sha256 || !matchesExceptVersion(file.buffer, before)) return false;
  }
  return true;
}

async function packetFreshness(rootDir, packet) {
  try {
    const profile = assertPacketContract(packet);
    const artifact = await hashSecureFile(rootDir, packet.artifact.path, { maxBytes: MAX_SOURCE_BYTES });
    if (artifact.sha256 !== packet.artifact.sha256 || artifact.bytes !== packet.artifact.bytes) {
      return { ok: false, reason: 'artifact_stale', path: packet.artifact.path };
    }
    const current = await collectAuthorities(rootDir, profile, packet.artifact.path);
    if (!await sameAuthorities(rootDir, current.authorities, packet.authorities)) {
      return { ok: false, reason: 'authorities_stale' };
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof ReviewStorageError && ['file_not_found', 'file_too_large'].includes(error.reason)) {
      return { ok: false, reason: error.reason, ...(error.details || {}) };
    }
    if (error instanceof ReviewEngineError) return { ok: false, reason: error.reason, ...(error.details || {}) };
    throw error;
  }
}

// The short name first, then the pre-1.74 full-digest name a project may still hold.
async function readPacketFile(rootDir, featureSlug, agent, packetId) {
  const packetPath = packetRelativePath(featureSlug, agent, packetId);
  try {
    return { loaded: await readSecureJson(rootDir, packetPath, { maxBytes: MAX_REPORT_BYTES }), path: packetPath };
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    const legacyPath = packetRelativePath(featureSlug, agent, packetId, { legacy: true });
    return { loaded: await readSecureJson(rootDir, legacyPath, { maxBytes: MAX_REPORT_BYTES }), path: legacyPath };
  }
}

// A record's short name, unless only its pre-1.74 full-digest name is stored: a
// draft written before the upgrade stays the draft its agent edits, and the
// same report (same digest, same bytes) is reused, never written twice.
async function storedName(rootDir, builder, ...args) {
  const exists = (relativePath) => resolveSecureFile(rootDir, relativePath, { maxBytes: MAX_REPORT_BYTES }).then(() => true, (error) => !isMissingFile(error));
  const short = builder(...args);
  const legacy = builder(...args, { legacy: true });
  return !(await exists(short)) && await exists(legacy) ? legacy : short;
}

async function loadPacket(rootDir, featureSlug, agent, packetId) {
  const { loaded, path: packetPath } = await readPacketFile(rootDir, featureSlug, agent, packetId);
  assertPacketContract(loaded.value, packetPath);
  return { packet: loaded.value, path: packetPath };
}

// A packet of this agent and document that is still current under another
// identity: the version stamp moved after it was prepared. Reusing it keeps
// its draft and its PASS; a second packet would ask for the review again.
async function currentPacketFor(rootDir, { feature_slug: featureSlug, agent }, artifactPath) {
  const paths = await listCanonicalJsonFiles(rootDir, reviewStorageDirectories(featureSlug).packets);
  const matches = [];
  for (const packetPath of paths) {
    try {
      const loaded = await readSecureJson(rootDir, packetPath, { maxBytes: MAX_REPORT_BYTES });
      const packet = loaded.value;
      if (packet?.agent !== agent || packet.feature_slug !== featureSlug || packet.artifact?.path !== artifactPath) continue;
      assertPacketContract(packet, packetPath);
      if ((await packetFreshness(rootDir, packet)).ok) matches.push({ packet, path: packetPath, stored_at_ms: loaded.modified_at_ms });
    } catch {
      // An unreadable packet is review:status's to report, never reused here.
    }
  }
  return matches.sort(newestStoredFirst)[0] || null;
}

async function prepareReview({ rootDir, featureSlug, agent, artifactPath, now = () => new Date().toISOString(), crossReviewer }) {
  const input = validateInputs(featureSlug, agent);
  const profile = resolveProfilePaths(input.agent, input.feature_slug);
  const artifact = await resolveArtifact(rootDir, profile, artifactPath);
  const sources = await collectAuthorities(rootDir, profile, artifact.path);
  const identity = {
    schema_version: PACKET_SCHEMA_VERSION,
    feature_slug: input.feature_slug,
    agent: input.agent,
    profile: profile.profile,
    review_mode: profile.review_mode,
    artifact: { path: artifact.path, sha256: artifact.sha256, bytes: artifact.bytes },
    authorities: sources.authorities,
    reference_path: profile.reference_path,
    challenge_lenses: profile.challenge_lenses,
    max_passes: 2
  };
  const packetId = packetIdFor(identity);
  let packetPath = packetRelativePath(input.feature_slug, input.agent, packetId);
  let packet;
  let created = false;

  try {
    ({ path: packetPath, loaded: { value: packet } } = await readPacketFile(rootDir, input.feature_slug, input.agent, packetId));
    assertPacketContract(packet, packetPath);
    if (!equalJson(packetIdentity(packet), identity)) throw engineError('immutable_packet_conflict');
  } catch (error) {
    if (!isMissingFile(error)) throw error;
    const current = await currentPacketFor(rootDir, input, artifact.path);
    if (current) {
      return preparationResult(rootDir, { packet: current.packet, packetPath: current.path, created, sources, crossReviewer });
    }
    packet = { packet_id: packetId, ...identity, prepared_at: now() };
    const validation = validateReviewPacket(packet);
    if (!validation.ok) throw engineError('generated_packet_invalid', { errors: validation.errors });
    try {
      const write = await atomicWriteImmutable(rootDir, packetPath, canonicalJson(packet), { maxBytes: MAX_REPORT_BYTES });
      created = write.created;
    } catch (writeError) {
      if (!(writeError instanceof ReviewStorageError) || writeError.reason !== 'immutable_conflict') throw writeError;
      const concurrent = await readSecureJson(rootDir, packetPath, { maxBytes: MAX_REPORT_BYTES });
      packet = concurrent.value;
      assertPacketContract(packet, packetPath);
      if (!equalJson(packetIdentity(packet), identity)) throw engineError('immutable_packet_conflict');
    }
  }

  return preparationResult(rootDir, { packet, packetPath, created, sources, crossReviewer });
}

function isIndependentDocument(packet) {
  return packet.agent === 'refiner' || packet.agent === 'sheldon';
}

async function prepareCrossReview(rootDir, packet, crossReviewer) {
  const { crossReview } = require('./cross-review');
  const result = await crossReview(rootDir, packet, { run: true, crossReviewer });
  // The document or a bound authority can change while the other CLI runs.
  if (!['disabled', 'unconfigured', 'noncanonical_artifact'].includes(result.reason)) {
    const freshness = await packetFreshness(rootDir, packet);
    if (!freshness.ok) throw engineError('stale_packet', freshness);
  }
  return result;
}

async function preparationResult(rootDir, { packet, packetPath, created, sources, crossReviewer }) {
  const draftPath = await storedName(rootDir, draftRelativePath, packet.feature_slug, packet.agent, packet.packet_id);
  const latestReport = await latestPromotedReport(rootDir, packet);
  const terminal = reusablePass(latestReport?.report);
  const challenge = REVIEW_PROFILES[packet.agent].challenge;
  return {
    ok: true,
    operation: 'prepare',
    exitCode: 0,
    created,
    terminal,
    ...(terminal ? {
      stop_reason: 'current_pass_exists',
      ...reviewDetails(latestReport.report),
      terminal_report_path: latestReport.path,
      terminal_completed_at: latestReport.report.completed_at
    } : {}),
    packet_path: packetPath,
    draft_path: draftPath,
    packet,
    ...(!terminal && isIndependentDocument(packet)
      ? { cross_review: await prepareCrossReview(rootDir, packet, crossReviewer) } : {}),
    ...(challenge ? { challenge } : {}),
    missing_authorities: sources.missing,
    context_sources: sources.context,
    missing_context: sources.missing_context,
    report_template: buildReportTemplate(packet),
    next_command: terminal
      ? null
      : `aioson review:check . --agent=${packet.agent} --feature=${packet.feature_slug} --report=${draftPath} --json`
  };
}

function assertReportBinding(report, packet, input) {
  const fields = ['feature_slug', 'agent', 'profile', 'review_mode'];
  for (const field of fields) {
    const expected = field === 'feature_slug' ? input.feature_slug : field === 'agent' ? input.agent : packet[field];
    if (report[field] !== expected) throw engineError('report_binding_mismatch', { field });
  }
  if (report.packet_id !== packet.packet_id) throw engineError('report_binding_mismatch', { field: 'packet_id' });
  if (!equalJson(report.artifact, { path: packet.artifact.path, sha256: packet.artifact.sha256 })) {
    throw engineError('report_binding_mismatch', { field: 'artifact' });
  }
  for (const finding of report.findings) {
    if (!packet.challenge_lenses.includes(finding.lens)) {
      throw engineError('report_lens_mismatch', { finding_id: finding.id, lens: finding.lens });
    }
  }
}

async function validateEvidencePaths(rootDir, report) {
  const evidence = [];
  for (const finding of report.findings) evidence.push(...finding.evidence);
  if (report.assurance) {
    for (const axis of ASSURANCE_AXES) evidence.push(...report.assurance[axis].evidence);
  }
  const paths = [...new Set(evidence.map((item) => item.path).filter(Boolean))];
  for (const evidencePath of paths) {
    await resolveSecureFile(rootDir, evidencePath, { maxBytes: Number.MAX_SAFE_INTEGER });
  }
}

const FRONTMATTER = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u;

// Evidence comes from the document body. Frontmatter is workflow metadata
// (`sheldon_review: approved`), never proof of a lens conclusion.
function anchorIssue(text, body, value, field) {
  if (containsAnchor(body, value)) return null;
  if (containsAnchor(text, value)) return field + '_in_frontmatter';
  return field + '_not_found_in_artifact';
}

async function checkAnchors(rootDir, report) {
  const file = await readSecureFile(rootDir, report.artifact.path, { maxBytes: MAX_SOURCE_BYTES });
  if (file.sha256 !== report.artifact.sha256) throw engineError('stale_packet');
  const text = file.buffer.toString('utf8');
  const body = text.replace(FRONTMATTER, '');
  const errors = [];
  const challenge = REVIEW_PROFILES[report.agent].challenge;
  for (const [lens, check] of Object.entries(report.lens_checks)) {
    const anchor = check.anchor && anchorIssue(text, body, check.anchor, 'anchor');
    if (anchor) errors.push({ path: '$.lens_checks.' + lens + '.anchor', reason: anchor });
    const quote = challenge.quote && check.challenge && anchorIssue(text, body, check.challenge, 'challenge');
    if (quote) errors.push({ path: '$.lens_checks.' + lens + '.challenge', reason: quote });
  }
  if (errors.length) throw engineError('invalid_report', { errors });
}

// Compare observed promotion sessions, never a reviewer-supplied claim. The
// reviewer can edit the artifact in place, so expose version drift separately.
async function observeContext(rootDir, packet, report) {
  const chat = resolveChatIdentity();
  // A process ID can span chats. Nested hosts do not identify the active one.
  const identified = chat?.hosts.length === 1 && chat.hosts[0] !== 'opencode';
  const session = identified ? sha256Canonical([packet.feature_slug, chat.key]) : null;
  const author = { refiner: 'briefing', sheldon: 'product' }[packet.agent];
  const context = { session, hosts: chat?.hosts || [], comparison: 'self_review', author_version: 'unknown' };
  if (!author) return context;
  context.comparison = 'unknown';
  const { crossReview, summarizeCrossReview } = require('./cross-review');
  const result = await crossReview(rootDir, packet);
  if (result.status === 'reviewed') context.cross_review = summarizeCrossReview(result, report);
  const prior = (await latestPromotedReport(rootDir, packet, author))?.report;
  if (!prior) return context;
  context.author_version = prior.artifact.sha256 === packet.artifact.sha256 ? 'same' : 'different';
  if (session && prior.review_context?.session) {
    context.comparison = session === prior.review_context.session ? 'same_session' : 'different_session';
  }
  return context;
}

function needsChallenge(report) {
  const challenge = REVIEW_PROFILES[report.agent]?.challenge;
  if (!challenge || report.review_status !== 'pass') return false;
  const check = report.lens_checks?.[challenge.lens];
  return check?.status !== 'pass' || !check.challenge;
}

// A PASS promoted before lens evidence existed keeps its verdict: gates and
// the workflow never rewind a stage it already cleared. It only stops being
// reusable, so the next review:prepare opens a fresh review.
function effectiveStatus(report) {
  return report ? report.review_status : 'prepared';
}

function reusablePass(report) {
  return report?.review_status === 'pass' && !needsChallenge(report);
}

// The CLI never writes a report without lens evidence, so such a report is
// older than any report that has it, whatever the file times say.
function isLegacyReport(report) {
  return usesLensChecks(report.profile) && (!report.lens_checks || needsChallenge(report));
}

function newestReportFirst(left, right) {
  return (isLegacyReport(left.report) - isLegacyReport(right.report))
    || storedAt(right) - storedAt(left)
    || Date.parse(right.report.completed_at) - Date.parse(left.report.completed_at)
    || newestStoredFirst(left, right);
}

function normalizedEvidence(text) {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function challengeWarnings(agent, lens, check) {
  const warnings = [];
  const anchor = check.anchor || '';
  const challenge = normalizedEvidence(check.challenge);
  if (challenge === normalizedEvidence(anchor) || challenge === normalizedEvidence(check.conclusion)) {
    warnings.push({ reason: 'repeated_challenge', lenses: [lens] });
  }
  if (agent === 'sheldon' && !/\bAC-[\w-]+/i.test(anchor)) {
    warnings.push({ reason: 'counterexample_without_ac', lenses: [lens] });
  }
  return warnings;
}

function lensWarnings({ agent, lens_checks: checks, review_context: context }) {
  const seen = new Map();
  const warnings = [];
  const uncited = context?.cross_review?.uncited_lenses;
  if (uncited?.length) warnings.push({ reason: 'cross_review_anchor_not_cited', lenses: uncited });
  for (const [lens, check] of Object.entries(checks)) {
    if (!check.conclusion) continue;
    const text = normalizedEvidence(check.conclusion);
    if (check.challenge) warnings.push(...challengeWarnings(agent, lens, check));
    if (seen.has(text)) warnings.push({ reason: 'repeated_conclusion', lenses: [seen.get(text), lens] });
    else seen.set(text, lens);
    if (check.anchor && !/[\p{L}\p{N}]/u.test(check.anchor)) warnings.push({ reason: 'weak_anchor', lenses: [lens] });
  }
  return warnings;
}

function reviewDetails(report) {
  if (!report || !usesLensChecks(report.profile)) return {};
  if (!report.lens_checks) return { needs_lens_checks: true };
  return {
    ...(needsChallenge(report) ? { needs_challenge: true } : {}),
    review_context: report.review_context,
    lens_warnings: lensWarnings(report),
    lens_status: Object.fromEntries(Object.entries(report.lens_checks).map(([lens, check]) => [lens, check.status]))
  };
}

async function checkReview({ rootDir, featureSlug, agent, reportPath }) {
  const input = validateInputs(featureSlug, agent);
  if (!reportPath) throw engineError('missing_report');
  const candidate = await readSecureJson(rootDir, reportPath, { maxBytes: MAX_REPORT_BYTES });
  const report = candidate.value;
  // Rechecking a promoted report confirms it, also one an earlier CLI stored
  // without lens evidence. Its file name carries its own hash, so a draft is
  // never taken for one, and a draft with review_context is refused below.
  const promoted = await readPromotedReport(rootDir, reportPath).catch(() => null);
  if (!promoted) {
    const validation = validateReviewReport(report);
    if (!validation.ok) throw engineError('invalid_report', { errors: validation.errors });
  }
  const loaded = await loadPacket(rootDir, input.feature_slug, input.agent, report.packet_id);
  assertReportBinding(report, loaded.packet, input);
  const freshness = await packetFreshness(rootDir, loaded.packet);
  if (!freshness.ok) throw engineError('stale_packet', freshness);
  if (promoted) return checkResult(report, { created: false, packetPath: loaded.path, reportPath: promoted.path });
  await validateEvidencePaths(rootDir, report);
  if (usesLensChecks(report.profile)) {
    await checkAnchors(rootDir, report);
    report.review_context = await observeContext(rootDir, loaded.packet, report);
  }

  const reportHash = reportHashFor(report);
  const canonicalPath = await storedName(rootDir, reportRelativePath, input.feature_slug, input.agent, report.packet_id, reportHash);
  const write = await atomicWriteImmutable(rootDir, canonicalPath, canonicalJson(report), { maxBytes: MAX_REPORT_BYTES });
  return checkResult(report, { created: write.created, packetPath: loaded.path, reportPath: canonicalPath });
}

function checkResult(report, { created, packetPath, reportPath }) {
  const requiresAction = report.review_status !== 'pass';
  return {
    ok: true,
    operation: 'check',
    exitCode: requiresAction ? 1 : 0,
    promoted: true,
    created,
    requires_action: requiresAction,
    review_status: report.review_status,
    ...reviewDetails(report),
    packet_path: packetPath,
    report_path: reportPath,
    report_hash: reportHashFor(report),
    report
  };
}

function reportBindingIssue(report, packet) {
  try {
    assertReportBinding(report, packet, { feature_slug: packet.feature_slug, agent: packet.agent });
    return null;
  } catch (error) {
    return { reason: error.reason, ...(error.details || {}) };
  }
}

function storedAt(record) {
  return Number.isFinite(record.stored_at_ms) ? record.stored_at_ms : 0;
}

function newestStoredFirst(left, right) {
  const byStorageTime = storedAt(right) - storedAt(left);
  return byStorageTime || right.path.localeCompare(left.path);
}

async function readPromotedReport(rootDir, reportPath) {
  const loaded = await readSecureJson(rootDir, reportPath, { maxBytes: MAX_REPORT_BYTES });
  const report = loaded.value;
  const validation = validateReviewReport(report, { historical: true });
  if (!validation.ok) throw engineError('invalid_report', { errors: validation.errors });
  if (!isCanonicalName(reportRelativePath, reportPath, report.feature_slug, report.agent, report.packet_id, reportHashFor(report))) {
    throw engineError('report_path_mismatch');
  }
  return { report, path: reportPath, stored_at_ms: loaded.modified_at_ms };
}

async function latestPromotedReport(rootDir, packet, author = null) {
  const directories = reviewStorageDirectories(packet.feature_slug);
  const reportPaths = await listCanonicalJsonFiles(rootDir, directories.reports);
  const matches = [];

  for (const reportPath of reportPaths) {
    try {
      const record = await readPromotedReport(rootDir, reportPath);
      const { report } = record;
      if (report.feature_slug !== packet.feature_slug || report.agent !== (author || packet.agent)) continue;
      if (report.artifact.path !== packet.artifact.path) continue;
      const bound = author ? (await loadPacket(rootDir, packet.feature_slug, author, report.packet_id)).packet : packet;
      if (reportBindingIssue(report, bound)) continue;
      matches.push(record);
    } catch {
      // Invalid historical reports remain visible through review:status but
      // never reopen or terminate a newly prepared review generation.
    }
  }

  matches.sort(newestReportFirst);
  return matches[0] || null;
}

// An agent whose document changed after its last review (Refiner after
// applied feedback) is no longer current. Name it instead of dropping it.
function staleAgents(packets, currentPackets) {
  return [...new Set(packets.map((record) => record.packet.agent))]
    .filter((agent) => !currentPackets.has(agent))
    .sort();
}

async function reviewStatus({ rootDir, featureSlug }) {
  const input = validateInputs(featureSlug, null, { agentRequired: false });
  const directories = reviewStorageDirectories(input.feature_slug);
  const packetPaths = await listCanonicalJsonFiles(rootDir, directories.packets);
  const reportPaths = await listCanonicalJsonFiles(rootDir, directories.reports);
  if (packetPaths.length === 0 && reportPaths.length === 0) {
    return { ok: true, operation: 'status', exitCode: 0, feature_slug: input.feature_slug, overall_status: 'empty', agents: [], assurance: {} };
  }

  const issues = [];
  const packets = [];
  const packetByKey = new Map();
  for (const packetPath of packetPaths) {
    try {
      const loaded = await readSecureJson(rootDir, packetPath, { maxBytes: MAX_REPORT_BYTES });
      const profile = assertPacketContract(loaded.value, packetPath);
      if (loaded.value.feature_slug !== input.feature_slug) throw engineError('packet_feature_mismatch');
      const freshness = await packetFreshness(rootDir, loaded.value);
      const record = { packet: loaded.value, path: packetPath, profile, freshness, stored_at_ms: loaded.modified_at_ms };
      packets.push(record);
      packetByKey.set(`${loaded.value.agent}|${loaded.value.packet_id}`, record);
    } catch (error) {
      issues.push({ path: packetPath, reason: error.reason || 'invalid_packet' });
    }
  }

  const reports = [];
  for (const reportPath of reportPaths) {
    try {
      const record = await readPromotedReport(rootDir, reportPath);
      const packetRecord = packetByKey.get(`${record.report.agent}|${record.report.packet_id}`);
      if (!packetRecord) throw engineError('report_packet_missing');
      const binding = reportBindingIssue(record.report, packetRecord.packet);
      if (binding) throw engineError(binding.reason, binding);
      reports.push({ ...record, packet: packetRecord });
    } catch (error) {
      issues.push({ path: reportPath, reason: error.reason || 'invalid_report' });
    }
  }

  const currentPackets = new Map();
  for (const record of packets) {
    if (!record.freshness.ok) continue;
    const previous = currentPackets.get(record.packet.agent);
    if (!previous || newestStoredFirst(record, previous) < 0) {
      currentPackets.set(record.packet.agent, record);
    }
  }
  if (currentPackets.size === 0) {
    for (const agent of new Set(packets.map((record) => record.packet.agent))) {
      issues.push({ agent, reason: 'no_current_packet' });
    }
  }

  const agents = [];
  const assurance = Object.fromEntries(ASSURANCE_AXES.map((axis) => [axis, []]));
  for (const [agent, packetRecord] of [...currentPackets.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const currentReports = reports
      .filter((item) => item.report.agent === agent && item.report.packet_id === packetRecord.packet.packet_id)
      .sort(newestReportFirst);
    const latest = currentReports[0] || null;
    agents.push({
      agent,
      profile: packetRecord.packet.profile,
      packet_id: packetRecord.packet.packet_id,
      packet_path: packetRecord.path,
      review_status: effectiveStatus(latest?.report),
      ...reviewDetails(latest?.report),
      report_path: latest ? latest.path : null,
      completed_at: latest ? latest.report.completed_at : null,
      ...(latest && latest.report.assurance ? { assurance: latest.report.assurance } : {})
    });
    if (latest && latest.report.assurance) {
      for (const axis of ASSURANCE_AXES) {
        assurance[axis].push({ agent, ...latest.report.assurance[axis] });
      }
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      operation: 'status',
      exitCode: 2,
      feature_slug: input.feature_slug,
      overall_status: 'invalid_or_stale',
      agents,
      assurance,
      stale_agents: staleAgents(packets, currentPackets),
      issues
    };
  }
  const reviewed = agents.filter((item) => item.review_status !== 'prepared');
  const attention = reviewed.some((item) => item.review_status !== 'pass');
  return {
    ok: true,
    operation: 'status',
    exitCode: attention ? 1 : 0,
    feature_slug: input.feature_slug,
    overall_status: reviewed.length === 0 ? 'empty' : attention ? 'attention_required' : 'clear',
    agents,
    assurance,
    stale_agents: staleAgents(packets, currentPackets),
    historical_stale_packets: packets.filter((record) => !record.freshness.ok).length
  };
}

module.exports = {
  ReviewEngineError,
  prepareReview,
  checkReview,
  reviewStatus,
  buildReportTemplate,
  packetIdentity,
  packetIdFor,
  reportHashFor,
  packetFreshness
};
