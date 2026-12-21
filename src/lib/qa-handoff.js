'use strict';

// This path suspends final QA. It cannot complete a stage, grant Gate D,
// publish, or mark the feature done. Resume restores the same QA checkpoint.
const path = require('node:path');
const { validateHandoffContract, validateSecurityForFeature, getBlockingRevisions } = require('../handoff-contract');
const { runTechnicalGate, formatGateError } = require('../workflow-gates');
const { evaluateContractIntegrityGate, formatContractIntegrityGateError } = require('../harness/contract-integrity-gate');
const { auditAcceptanceCriteriaTests, manualCriteria } = require('./ac-test-audit');
const { readPolicy, safeWrite } = require('./delivery-followups');
const { readProjectFile } = require('./plan-document');
const { WAITING, validationReview, folder } = require('./external-checks');
const { parseFeatureRegistry, writeFeatureRow } = require('./feature-registry');
const { archiveFeatureState } = require('./workflow-binding');

function validationCommands(slug) {
  return {
    resume: 'aioson feature:triage . --resume=' + slug,
    review: 'aioson workflow:next . --expect-feature=' + slug,
    report: folder(slug) + '/validation.md'
  };
}

async function deferChecks(root, slug, input, phase = null) {
  return require('./workflow-binding').withWorkflowLock(root, async () => {
    const { file, checks, replaced } = await require('./external-checks').mergeChecks(root, slug, input, phase);
    await safeWrite(root, file, JSON.stringify(checks, null, 2) + '\n');
    return { replaced };
  });
}

async function awaitingValidation(root) {
  let rows;
  try { rows = parseFeatureRegistry(await readProjectFile(root, '.aioson/context/features.md')).rows; }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return rows.filter(row => row.status === WAITING).map(row => ({ feature: row.slug, ...validationCommands(row.slug) }));
}

function reportText(review, locale) {
  const pt = /^pt/i.test(locale);
  const labels = pt
    ? ['Aguardando homologação', 'O ciclo automático terminou. A aprovação final e a publicação continuam pendentes.',
      'Verificado', 'Testes pendentes', 'Como testar', 'Resultado esperado', 'Retomar o QA após os testes',
      'Para uma correção pontual, chame @dev com um Simple Plan. Para ampliar o escopo, inicie uma nova feature com @briefing.']
    : ['Awaiting validation', 'Automation has stopped. Final QA approval and publication remain pending.',
      'Verified', 'Pending checks', 'Steps', 'Expected result', 'Resume QA after testing',
      'Ask @dev for a Simple Plan for a bounded fix. Start a new feature with @briefing for new scope.'];
  const lines = ['# ' + labels[0] + ' — ' + review.feature, '', labels[1], '', '## ' + labels[2], '', review.local_evidence];
  for (const item of review.verified) lines.push('- ' + item.ac + ' — ' + item.evidence);
  lines.push('', '## ' + labels[3]);
  for (const item of review.pending) {
    lines.push('', '### ' + item.ac + ' — ' + item.id, '', item.reason, '', '**' + labels[4] + '**', '', item.steps, '', '**' + labels[5] + '**', '', item.expected);
  }
  lines.push('', '## ' + labels[6], '', '    ' + review.resume, '    ' + review.review, '', labels[7], '');
  return lines.join('\n');
}

async function requireLocalCoverage(root, slug, review) {
  const audit = await auditAcceptanceCriteriaTests(root, slug, { requireCriteria: true, requireAssertions: true, acceptQaEvidence: true });
  if (audit.summary.oracle_defects) throw new Error('Fix invalid test oracles before validation');
  if (audit.ok) return;
  const manual = await manualCriteria(root, slug);
  const pending = new Set(review.pending.map(check => check.ac));
  const outstanding = audit.missing.filter(id => !manual.has(id.toUpperCase()) || !pending.has(id.toUpperCase()));
  if (audit.test_scope.issues.length || outstanding.length) throw new Error('Missing local AC tests: ' + outstanding.join(', '));
}

async function verifyLocalWork(root, state, options, review) {
  const slug = state.featureSlug;
  const contract = await validateHandoffContract(root, state, 'dev');
  if (!contract.ok) throw new Error(contract.missing.join('\n'));
  const security = await validateSecurityForFeature(root, slug, { includeWarnings: true });
  if (security.length) throw new Error(security.join('\n'));
  const revisions = await getBlockingRevisions(root, slug);
  if (revisions.length) throw new Error('Resolve blocking revisions before handoff');
  await requireLocalCoverage(root, slug, review);
  const gate = await evaluateContractIntegrityGate(root, slug, { runChecks: true, timeout: options.timeout, onProgress: options.onProgress });
  if (!gate.ok) throw new Error(formatContractIntegrityGateError(gate, 'qa'));
  const technical = await runTechnicalGate(root, 'qa');
  if (!technical.ok) throw new Error(formatGateError(technical));
}

async function parkReview(root, state, review, text) {
  const slug = state.featureSlug;
  await safeWrite(root, review.report, text);
  await safeWrite(root, folder(slug) + '/validation.json', JSON.stringify(review, null, 2) + '\n');
  const archived = await archiveFeatureState(root, state);
  if (!archived.persisted) throw new Error('Cannot preserve the QA checkpoint');
  const result = await writeFeatureRow(root, { slug, status: WAITING, completed: '—' }, {
    resolveStarted(row) {
      if (row?.status !== 'in_progress') throw new Error('Final QA requires an in-progress feature');
      return row.started;
    }
  });
  if (!result.written) throw new Error('Cannot record the pending validation in features.md');
  const close = require('../commands/feature-close');
  const dir = path.join(root, '.aioson', 'context');
  await close.retireWorkflowStateForClosedFeature(dir, slug);
  await close.retireDevStateForClosedFeature(root, dir, slug);
}

async function handoffValidation(root, state, options, locale, logger) {
  const slug = state.featureSlug;
  if ((state.current || state.next) !== 'qa' || state.detour?.active || state.sequence.at(-1) !== 'qa'
    || !state.completed.includes('dev') || state.completed.includes('qa')) throw new Error('External validation requires final QA after DEV');
  const policy = await readPolicy(root);
  const manual = options['handoff-validation'] === true;
  const base = { featureSlug: slug, agent: null, completedStage: null, mode: state.mode, completed: state.completed };
  if (options.step === true || (!manual && !(policy.enabled && policy.auto_close))) {
    const command = 'aioson workflow:next . --expect-feature=' + slug + ' --complete=qa --handoff-validation';
    logger.log('External checks pending. Owner handoff: ' + command);
    return { ...base, ok: true, current: 'qa', closure: { attempted: false, state: 'decision_required', command } };
  }
  const report = () => readProjectFile(root, '.aioson/context/qa-report-' + slug + '.md');
  const qa = await report();
  const review = { ...await validationReview(root, slug, qa), ...validationCommands(slug) };
  await verifyLocalWork(root, state, options, review);
  if (qa !== await report()) throw new Error('QA evidence changed during verification');
  const text = reportText(review, locale);
  await parkReview(root, state, review, text);
  logger.log(text);
  return { ...base, ok: true, current: null, next: null, closure: { ...review, attempted: true, ok: true, approved: false, summary: text } };
}

module.exports = { handoffValidation, awaitingValidation, deferChecks, validationCommands };
