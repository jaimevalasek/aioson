'use strict';

const { resolveProjectRoot } = require('../verification/path-policy');
const {
  prepareReview,
  checkReview,
  reviewStatus
} = require('../review-intelligence/engine');

function showCrossReview(review, logger) {
  if (!review) return;
  if (review.status === 'skipped') {
    logger.log('  cross-review skipped: ' + review.reason + (review.cause ? ' (' + review.cause + ')' : ''));
    return;
  }
  const issues = Array.isArray(review.concerns) ? review.concerns : null;
  logger.log(`  advisory cross-review: ${review.author_model} -> ${review.tool}/${review.model}, concerns=${issues?.length ?? review.concerns}, truncated=${review.truncated}`);
  for (const item of issues || []) logger.log(`    [${item.lens}] ${item.anchor}: ${item.concern}`);
}

function showEvidence(result, logger) {
  // A legacy PASS still clears completed stages; only reuse needs a fresh review.
  if (result.needs_lens_checks) logger.log('  legacy report: valid for completed stages; the next review:prepare adds lens checks');
  if (result.needs_challenge) logger.log('  legacy report: valid for completed stages; the next review:prepare adds the role challenge');
  if (!result.lens_status) return;
  const context = result.review_context;
  showCrossReview(context?.cross_review, logger);
  const statuses = Object.entries(result.lens_status).map(([lens, status]) => lens + '=' + status);
  logger.log('  lenses: ' + statuses.join(', '));
  for (const warning of result.lens_warnings) logger.log('  ' + warning.reason + ': ' + warning.lenses.join(', '));
  logger.log('  session: ' + (context?.comparison || 'unknown') + ', author version: ' + (context?.author_version || 'unknown'));
}

const FAILURE_HINTS = {
  stale_packet: 'The document or a bound authority changed. Run review:prepare again and check the new draft.',
  missing_report: 'Pass --report=<draft_path>, the path review:prepare returned.'
};

function failure(operation, error, logger) {
  const reason = error && error.reason ? error.reason : 'review_operation_failed';
  const result = {
    ok: false,
    operation,
    exitCode: 2,
    reason,
    error: {
      code: reason,
      ...(error && error.details && Object.keys(error.details).length > 0 ? { details: error.details } : {})
    }
  };
  logger.error(`${operation} failed: ${reason}`);
  for (const issue of error?.details?.errors || []) logger.error(`  ${issue.path}: ${issue.reason}`);
  const hint = FAILURE_HINTS[reason];
  if (hint) {
    result.hint = hint;
    logger.error('  ' + hint);
  }
  return result;
}

async function runReviewPrepare({ args, options = {}, logger }) {
  const rootDir = resolveProjectRoot(process.cwd(), args[0] || '.');
  try {
    const result = await prepareReview({
      rootDir,
      featureSlug: options.feature,
      agent: options.agent,
      artifactPath: options.artifact
    });
    logger.log(`review:prepare ${result.created ? 'created' : 'current'} — ${result.packet.agent}/${result.packet.profile}`);
    logger.log(`  packet: ${result.packet_path}`);
    logger.log(`  draft: ${result.draft_path}`);
    if (result.terminal) showEvidence(result, logger);
    else {
      showCrossReview(result.cross_review, logger);
      if (result.challenge) logger.log('  lens_checks.' + result.challenge.lens + '.challenge: ' + result.challenge.test);
      logger.log(`  next: ${result.next_command}`);
    }
    return result;
  } catch (error) {
    return failure('review:prepare', error, logger);
  }
}

async function runReviewCheck({ args, options = {}, logger }) {
  const rootDir = resolveProjectRoot(process.cwd(), args[0] || '.');
  try {
    const result = await checkReview({
      rootDir,
      featureSlug: options.feature,
      agent: options.agent,
      reportPath: options.report
    });
    logger.log(`review:check ${result.review_status} — ${result.report.agent}/${result.report.profile}`);
    logger.log(`  report: ${result.report_path}`);
    showEvidence(result, logger);
    if (result.requires_action) logger.log('  action required: inspect findings and owners before handoff.');
    return result;
  } catch (error) {
    return failure('review:check', error, logger);
  }
}

async function runReviewStatus({ args, options = {}, logger }) {
  const rootDir = resolveProjectRoot(process.cwd(), args[0] || '.');
  try {
    const result = await reviewStatus({ rootDir, featureSlug: options.feature });
    logger.log(`review:status ${result.overall_status} — ${result.feature_slug}`);
    for (const item of result.agents || []) {
      logger.log(`  ${item.agent}: ${item.review_status}`);
      showEvidence(item, logger);
    }
    if (result.stale_agents?.length) {
      logger.log(`  stale: ${result.stale_agents.join(', ')} (document changed after the last review)`);
    }
    if (result.issues && result.issues.length > 0) {
      logger.log(`  issues: ${result.issues.length}`);
    }
    return result;
  } catch (error) {
    return failure('review:status', error, logger);
  }
}

module.exports = {
  runReviewPrepare,
  runReviewCheck,
  runReviewStatus
};
