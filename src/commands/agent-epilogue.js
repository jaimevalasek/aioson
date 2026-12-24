'use strict';

const { runPulseUpdate } = require('./pulse-update');
const { runDossierAddFinding } = require('./dossier');
const { runGateApprove } = require('./gate-approve');
const { runAgentDone } = require('./runtime');
const { resolveTargetDir } = require('../lib/project-root');
const { protectionLines } = require('../lib/security/app-protection');
const { inspectTemplateVersion, sessionTemplateWarning } = require('../template-version-status');

function normalizeAgent(value) {
  return String(value || '').trim().replace(/^@/, '');
}

function normalizeList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  return String(value).split(',').map((item) => item.trim()).filter(Boolean);
}

function makeSilentLogger() {
  return { log() {}, error() {}, warn() {} };
}

function pushStep(steps, name, result) {
  steps.push({
    name,
    ok: Boolean(result && result.ok),
    skipped: Boolean(result && result.skipped),
    reason: result && (result.reason || result.error || null)
  });
}

function formatAutoAdvance(autoAdvance) {
  if (!autoAdvance) return null;
  if (autoAdvance.advanced) {
    const nextStage = autoAdvance.result && (autoAdvance.result.next || autoAdvance.result.nextStage);
    return `workflow auto-advanced${nextStage ? ` -> ${nextStage}` : ''}`;
  }
  return `workflow skip: ${autoAdvance.skipped || 'not_advanced'}`;
}

function rulesAdvisoryReason(report) {
  const { MED: med = 0, LOW: low = 0 } = report.by_severity;
  const advisory = [med ? `${med} MED` : null, low ? `${low} LOW` : null].filter(Boolean).join(' / ');
  return advisory ? `${advisory} worth a second look${protectionNote(report)}` : null;
}

// A missing protection that is only counted reaches nobody: it is named.
function protectionNote(report) {
  const lines = protectionLines(report);
  return lines.length > 0 ? `. Security: ${lines.join(' | ')}` : '';
}

// Surface the advisory artifact done-gate that agent:done resolved for this
// agent (peripheral artifact-producing agents only; null otherwise). Advisory:
// a skipped/failed check is shown but never added to `errors`, so it cannot
// flip `ok`.
function pushArtifactGate(steps, doneResult) {
  const va = doneResult && doneResult.verify_artifact;
  if (!va) return;
  pushStep(steps, 'verify:artifact', { ok: va.skipped ? true : va.ok, skipped: va.skipped, reason: va.reason });
  // Secondary kinds ride the same done-gate (`also:` in artifact-kinds — the
  // visual measurement next to a review or a squad pilot). agent:done prints
  // them in human mode; the epilogue runs it with json:true, so without this
  // loop every rider of an epilogue-routed agent vanished in silence.
  for (const rider of Array.isArray(va.also) ? va.also : []) {
    pushStep(steps, `verify:artifact:${rider.kind}`, { ok: rider.skipped ? true : rider.ok, skipped: rider.skipped, reason: rider.reason });
  }
}

// Agents this CLI knows by other names (advisory): the next step the closing
// message names may not exist here. Every agent run ends at this command, the
// ones of an old project included.
async function pushTemplateSkew(steps, targetDir) {
  const warning = await inspectTemplateVersion(targetDir).then(sessionTemplateWarning, () => null);
  if (warning) pushStep(steps, 'template:version', { ok: false, reason: warning });
}

async function runAgentEpilogue({ args, options = {}, logger, t }) {
  const targetDir = resolveTargetDir(args);
  const agent = normalizeAgent(options.agent);
  const summary = String(options.summary || options.message || '').trim();
  const feature = options.feature ? String(options.feature).trim() : null;
  const action = options.action ? String(options.action).trim() : summary;
  const next = options.next ? String(options.next).trim() : null;
  const gate = options.gate ? String(options.gate).trim() : null;
  const approveGate = options['approve-gate'] || options.approveGate
    ? String(options['approve-gate'] || options.approveGate).trim().toUpperCase()
    : null;
  const verdict = options.verdict ? String(options.verdict).trim().toUpperCase() : null;
  const artifacts = normalizeList(options.artifacts);
  // Artifact done-gate locators — forwarded verbatim to agent:done so the
  // advisory verify:artifact auto-fire works for locator-keyed kinds too
  // (test-report/review/orache-report/shakedown/…), not only when the agent
  // calls agent:done directly.
  const slug = options.slug ? String(options.slug).trim() : null;
  const file = options.file ? String(options.file).trim() : null;
  const dir = options.dir ? String(options.dir).trim() : null;
  const strict = Boolean(options.strict);
  const steps = [];
  const errors = [];
  const silentLogger = makeSilentLogger();

  if (!agent) {
    const failure = { ok: false, reason: 'missing_agent' };
    if (options.json) return failure;
    logger.error('--agent=<agent> is required.');
    return failure;
  }

  if (!summary) {
    const failure = { ok: false, reason: 'missing_summary' };
    if (options.json) return failure;
    logger.error('--summary="<summary>" is required.');
    return failure;
  }

  if (approveGate) {
    const gateResult = await runGateApprove({
      args: [targetDir],
      options: {
        feature,
        gate: approveGate,
        agent,
        json: true
      },
      logger: silentLogger
    });
    pushStep(steps, 'gate:approve', gateResult);
    if (!gateResult.ok) {
      errors.push({ step: 'gate:approve', reason: gateResult.reason || 'gate_failed', result: gateResult });
      if (strict) {
        const failure = { ok: false, reason: 'gate_approve_failed', steps, errors };
        if (options.json) return failure;
        logger.error(`agent:epilogue blocked: gate ${approveGate} approval failed.`);
        return failure;
      }
    }
  }

  if (!options['no-pulse'] && !options.noPulse) {
    const pulseResult = await runPulseUpdate({
      args: [targetDir],
      options: {
        agent,
        ...(feature ? { feature } : {}),
        ...(gate || approveGate ? { gate: gate || `Gate ${approveGate}: approved` } : {}),
        ...(action ? { action } : {}),
        ...(next ? { next } : {}),
        ...(verdict ? { verdict } : {}),
        json: true
      },
      logger: silentLogger
    });
    pushStep(steps, 'pulse:update', pulseResult);
    if (!pulseResult.ok) {
      errors.push({ step: 'pulse:update', reason: pulseResult.reason || 'pulse_failed', result: pulseResult });
    }
  } else {
    pushStep(steps, 'pulse:update', { ok: true, skipped: true, reason: 'disabled' });
  }

  if (feature && !options['no-dossier'] && !options.noDossier) {
    const dossierResult = await runDossierAddFinding({
      args: [targetDir],
      options: {
        slug: feature,
        agent,
        section: options.section ? String(options.section) : 'Agent Trail',
        content: options.content ? String(options.content) : summary,
        json: true
      },
      logger: silentLogger
    });
    pushStep(steps, 'dossier:add-finding', dossierResult);
    if (!dossierResult.ok) {
      errors.push({ step: 'dossier:add-finding', reason: dossierResult.reason || 'dossier_failed', result: dossierResult });
    }
  } else {
    pushStep(steps, 'dossier:add-finding', { ok: true, skipped: true, reason: feature ? 'disabled' : 'missing_feature' });
  }

  const doneResult = await runAgentDone({
    args: [targetDir],
    options: {
      agent,
      summary,
      ...(feature ? { feature } : {}),
      ...(verdict ? { verdict } : {}),
      ...(artifacts.length > 0 ? { artifacts: artifacts.join(',') } : {}),
      ...(slug ? { slug } : {}),
      ...(file ? { file } : {}),
      ...(dir ? { dir } : {}),
      json: true
    },
    logger: silentLogger,
    t
  });
  pushStep(steps, 'agent:done', doneResult);
  if (!doneResult.ok) {
    errors.push({ step: 'agent:done', reason: doneResult.reason || doneResult.error || 'agent_done_failed', result: doneResult });
  }

  pushArtifactGate(steps, doneResult);
  await pushTemplateSkew(steps, targetDir);

  // Delivery→git parity resolved by agent:done. Advisory like the artifact
  // gate: it reports whether the session's work reached git, and never flips
  // `ok`. Silent tiers are still pushed so the epilogue JSON is a complete
  // record of what was measured.
  if (doneResult && doneResult.delivery_parity) {
    const dp = doneResult.delivery_parity;
    pushStep(steps, 'delivery:parity', {
      ok: dp.tier !== 'advisory',
      skipped: dp.tier === 'skipped',
      tier: dp.tier,
      authored: dp.authored,
      reason: dp.reason
    });
  }

  // Advisory contract-integrity signal for untracked (prompt-only) dev/qa
  // completions. The tracked `workflow:next --complete` / `feature:close` paths
  // enforce this as a HARD gate; a direct Claude Code session never calls them,
  // so we surface the same signal here without blocking the best-effort
  // epilogue (never added to `errors`, so it cannot flip `ok`).
  if ((agent === 'dev' || agent === 'qa') && feature) {
    let advisory = null;
    try {
      const { evaluateContractIntegrityGate } = require('../harness/contract-integrity-gate');
      advisory = await evaluateContractIntegrityGate(targetDir, feature, { runChecks: false });
    } catch {
      advisory = null;
    }
    if (advisory && advisory.ok === false) {
      pushStep(steps, 'contract:integrity', {
        ok: false,
        reason: `${advisory.errors.map((e) => e.code).join(', ')} — advisory only; the tracked workflow blocks on this. Run: aioson harness:check . --slug=${feature} --json`
      });
    } else if (advisory) {
      pushStep(steps, 'contract:integrity', { ok: true });
    }
  }

  // Advisory code-quality signal (audit:code) over the CHANGED files for dev/qa
  // completions — the non-security categories (anti-patterns, TODOs, dead code,
  // duplication). Scoped to the diff so it is about the work just done; advisory
  // only (never added to `errors`, so it cannot flip `ok`). This is what makes the
  // scan auto-fire in the flow instead of relying on the agent to remember to run
  // it; @qa still treats a HIGH as a Gate-D blocker.
  if (agent === 'dev' || agent === 'qa') {
    let codeAudit = null;
    try {
      const { runAuditCode } = require('./audit-code');
      codeAudit = await runAuditCode({
        args: [targetDir],
        options: { changed: true, json: true, suppressExitCode: true },
        logger: silentLogger
      });
    } catch {
      codeAudit = null;
    }
    if (codeAudit && codeAudit.by_severity && codeAudit.scanned_files > 0) {
      const high = codeAudit.by_severity.HIGH || 0;
      const med = codeAudit.by_severity.MED || 0;
      if (high > 0) {
        const cats = Object.keys(codeAudit.by_category || {}).join(', ');
        pushStep(steps, 'audit:code', {
          ok: false,
          reason: `${high} HIGH${med ? ` / ${med} MED` : ''} in changed files (${cats}) — advisory; @qa treats HIGH as a Gate-D blocker. See .aioson/context/audit-code.json`
        });
      } else {
        pushStep(steps, 'audit:code', { ok: true, reason: med ? `${med} MED advisory` : null });
      }
    }
  }

  // Deterministic rule-compliance signal (rules:check) over the CHANGED files.
  // Fired here, at completion, because this is the last moment the agent still
  // has the context to fix what it just wrote — the workflow stage gate will
  // refuse the handoff for the same violation a few seconds later, and finding
  // out then costs a whole re-entry. A rule violation is the project's own
  // contract being broken, so this step reports FAIL rather than advice.
  if (agent === 'dev' || agent === 'qa') {
    let rulesReport = null;
    try {
      const { runRulesCheck } = require('./rules-check');
      rulesReport = await runRulesCheck({
        args: [targetDir],
        options: { changed: true, json: true, suppressExitCode: true },
        logger: silentLogger
      });
    } catch {
      rulesReport = null;
    }
    if (rulesReport && rulesReport.rules_enforced && rulesReport.rules_enforced.length > 0) {
      const high = rulesReport.by_severity.HIGH || 0;
      const med = rulesReport.by_severity.MED || 0;
      const broken = rulesReport.rules_enforced.filter((rule) => !rule.ok).map((rule) => rule.name);
      if (high > 0) {
        const samples = (rulesReport.findings || [])
          .filter((finding) => finding.severity === 'HIGH')
          .slice(0, 3)
          .map((finding) => `${finding.file}:${finding.line}`)
          .join(', ');
        pushStep(steps, 'rules:check', {
          ok: false,
          reason: `${high} violation(s)${med ? ` / ${med} MED` : ''} of ${broken.join(', ')} in changed files (${samples}) — a rule outranks the PRD, the plan, and any recorded deviation. See .aioson/context/rules-check.json${protectionNote(rulesReport)}`
        });
      } else {
        pushStep(steps, 'rules:check', { ok: true, reason: rulesAdvisoryReason(rulesReport) });
      }
    }
  }

  const ok = doneResult.ok && (strict ? errors.length === 0 : !errors.some((error) => error.step === 'agent:done'));
  const result = {
    ok,
    targetDir,
    agent: `@${agent}`,
    feature,
    summary,
    steps,
    errors,
    agent_done: doneResult
  };

  if (options.json) return result;

  logger.log(`agent:epilogue — @${agent} (${ok ? 'ok' : 'issues'})`);
  for (const step of steps) {
    const marker = step.skipped ? 'skip' : step.ok ? 'ok' : 'fail';
    logger.log(`  ${marker} ${step.name}${step.reason ? ` (${step.reason})` : ''}`);
  }
  const autoAdvanceMessage = formatAutoAdvance(doneResult.auto_advance);
  if (autoAdvanceMessage) logger.log(`  ${autoAdvanceMessage}`);
  return result;
}

module.exports = {
  runAgentEpilogue
};
