'use strict';

/**
 * aioson commit:prepare — pre-collect commit context so @committer spends tokens
 * only on creative work (message writing), not on file exploration.
 *
 * Usage:
 *   aioson commit:prepare .
 *   aioson commit:prepare . --staged-only
 *   aioson commit:prepare . --agent-safe --staged-only --mode=headless
 *   aioson commit:prepare . --json
 *   aioson commit:prepare . src/feature/ docs/new.md     (explicit paths, no picker)
 *   aioson commit:prepare . --untrack-generated          (the files aioson rewrites leave git, stay on disk)
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { runGitGuard } = require('./git-guard');
const { promptPicker } = require('../lib/terminal-picker');
const { evaluatePathRules, loadGuardConfig, runGit, resolveGitRoot, readIndexSnapshot, sameIndexSnapshot } = require('../lib/git-commit-guard');
const { resolveTargetDir } = require('../lib/project-root');
const { stagePaths, resolveExplicitPaths, listTrackedIgnoredPaths } = require('../lib/git-stage');
const { listVersionedGenerated, stopVersioning } = require('../lib/generated-files');

const TRACKED_IGNORED_REASON = 'tracked file matches .gitignore — managed/ignored path; `git rm -r --cached -- <path>` stops tracking it';

function parseGitStatusShort(gitRoot) {
  // core.quotePath=false makes git emit non-ASCII paths literally (UTF-8) instead
  // of C-style double-quoted/escaped form, so the parsed path is the real path and
  // `git add -- <path>` later targets the correct file.
  const output = runGit(gitRoot, ['-c', 'core.quotePath=false', 'status', '--short']);
  const lines = output.split('\n').filter(Boolean);
  const staged = [];
  const unstaged = [];
  const untracked = [];

  for (const line of lines) {
    const status = line.slice(0, 2);
    const rawPath = line.slice(3);
    // Handle "R" rename format: "R  old -> new"
    const filePath = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop() : rawPath;

    const isStaged = status[0] !== ' ' && status[0] !== '?';
    const isUnstaged = status[1] !== ' ' && status[1] !== '?';
    const isUntracked = status === '??';

    if (isUntracked) {
      untracked.push(filePath);
    } else {
      if (isStaged) staged.push(filePath);
      if (isUnstaged) unstaged.push(filePath);
    }
  }

  return { staged, unstaged, untracked };
}

function askQuestion(rl, questionText) {
  return new Promise((resolve) => {
    rl.question(questionText, (answer) => {
      resolve(answer.trim());
    });
  });
}

/**
 * Builds picker items for the rich TUI: groups by git status (Modified vs
 * Untracked), pre-evaluates each path against git-guard rules, and produces
 * the per-item state used by promptPicker:
 *
 *   - locked = true  → file would be blocked by git-guard (e.g. node_modules,
 *                       .idea, build artifacts). Cannot be checked. The reason
 *                       is shown in the row hint and on space press.
 *   - badge   = '⚠'  → file matches a warning rule (backup, *.sqlite, scratch
 *                       names) — checkable but flagged.
 *   - hint    = small grey text describing why a row is locked/warned, or the
 *                       short relative directory.
 *
 * Default checked state: safe and warned files start checked (match existing
 * "press Enter to stage everything" muscle memory). Locked files stay
 * unchecked and locked.
 */
function buildPickerItems(unstaged, untracked, guardConfig, trackedIgnored = new Set()) {
  const cfg = guardConfig || {};
  const dirHint = (p) => {
    const dir = p.split('/').slice(0, -1).join('/');
    return dir ? `· ${dir}` : '';
  };

  const make = (filePath, group) => {
    const evalResult = evaluatePathRules(filePath, cfg);
    const isBlocked = evalResult.blocked.length > 0;
    const warnedReasons = evalResult.warned.map((w) => w.reason);
    if (trackedIgnored.has(filePath)) warnedReasons.push(TRACKED_IGNORED_REASON);
    const hasWarning = warnedReasons.length > 0;
    const reason = isBlocked
      ? evalResult.blocked.map((b) => b.reason).join('; ')
      : hasWarning
        ? warnedReasons.join('; ')
        : '';
    return {
      id: filePath,
      label: filePath,
      group,
      checked: !isBlocked,
      locked: isBlocked,
      badge: isBlocked ? 'BLOCK' : hasWarning ? 'WARN' : '',
      hint: reason || dirHint(filePath),
      blockReason: reason
    };
  };

  return [
    ...unstaged.map((p) => make(p, 'Modified')),
    ...untracked.map((p) => make(p, 'Untracked'))
  ];
}

async function promptFileSelectionPicker(unstaged, untracked, guardConfig, trackedIgnored) {
  const items = buildPickerItems(unstaged, untracked, guardConfig, trackedIgnored);
  if (items.length === 0) return [];

  const blockedCount = items.filter((i) => i.locked).length;
  const warnedCount = items.filter((i) => i.badge === 'WARN').length;
  const subtitle = [
    `${unstaged.length} modified, ${untracked.length} untracked`,
    blockedCount > 0 ? `${blockedCount} \x1B[31mblocked by git-guard\x1B[0m` : null,
    warnedCount > 0 ? `${warnedCount} \x1B[33mwarn\x1B[0m` : null
  ].filter(Boolean).join(' · ');

  return promptPicker(items, {
    title: 'commit:prepare — select files to stage',
    subtitle,
    summary: ({ checkedCount, totalCount, lockedCount, filteredCount }) => {
      const filterNote = filteredCount !== totalCount ? ` · ${filteredCount} match filter` : '';
      return `${checkedCount} selected · ${lockedCount} locked · ${totalCount} total${filterNote}`;
    }
  });
}

async function promptYesNo(questionText) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await askQuestion(rl, `${questionText} (s/N): `);
  rl.close();
  return answer.toLowerCase() === 's' || answer.toLowerCase() === 'sim';
}

async function promptMenu(items, questionText) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  process.stdout.write('\n');
  items.forEach((item, i) => {
    process.stdout.write(`  ${i + 1}. ${item}\n`);
  });
  process.stdout.write('\n');

  const answer = await askQuestion(rl, `${questionText} `);
  rl.close();

  const num = parseInt(answer, 10);
  if (isNaN(num) || num < 1 || num > items.length) return -1;
  return num;
}

async function resolveGuardFindings(gitRoot, guardResult, logger) {
  const findings = [
    ...(guardResult.errors || []).map((f) => ({ ...f, severity: 'error' })),
    ...(guardResult.warnings || []).map((f) => ({ ...f, severity: 'warning' }))
  ];

  if (findings.length === 0) return { ok: true, allowWarnings: false };

  const guardPath = path.join(gitRoot, '.aioson', 'git-guard.json');
  let guardConfig = {};
  try {
    guardConfig = JSON.parse(fs.readFileSync(guardPath, 'utf8'));
  } catch {
    guardConfig = { version: 1, allowPaths: [], contentAllowPaths: [], contentAllowRules: [], blockPaths: [], allowExtensions: [], blockExtensions: [] };
  }
  if (!Array.isArray(guardConfig.contentAllowPaths)) guardConfig.contentAllowPaths = [];
  if (!Array.isArray(guardConfig.contentAllowRules)) guardConfig.contentAllowRules = [];
  if (!Array.isArray(guardConfig.blockPaths)) guardConfig.blockPaths = [];

  const toUnstage = [];
  let guardConfigChanged = false;
  let allowWarnings = false;

  for (const finding of findings) {
    const label = finding.severity === 'error' ? '[ERRO]' : '[AVISO]';
    process.stdout.write(`\n${label} ${finding.path}\n`);
    process.stdout.write(`  Motivo: ${finding.reason} [${finding.id}]\n`);

    const isContent = finding.type === 'content';
    const menuItems = [];
    const actions = [];

    if (isContent) {
      menuItems.push(`Confirmar falso positivo somente para a regra ${finding.id} neste caminho`);
      actions.push('content_rule_allow');
    }
    menuItems.push('Bloquear permanentemente (adicionar a blockPaths)');
    actions.push('block');
    menuItems.push('Remover do stage (não comitar agora)');
    actions.push('unstage');
    if (finding.severity === 'warning') {
      menuItems.push('Ignorar este aviso e continuar');
      actions.push('ignore');
    }

    const choice = await promptMenu(menuItems, 'O que fazer com este arquivo?');
    if (choice === -1) {
      logger.log('Entrada inválida — mantendo bloqueio.');
      return { ok: false, allowWarnings: false };
    }

    const action = actions[choice - 1];

    if (action === 'content_rule_allow') {
      let scopedRule = guardConfig.contentAllowRules.find((entry) => entry
        && entry.path === finding.path
        && typeof entry.reason === 'string'
        && Array.isArray(entry.rules));
      if (!scopedRule) {
        scopedRule = {
          path: finding.path,
          rules: [],
          reason: 'confirmed false positive via commit:prepare'
        };
        guardConfig.contentAllowRules.push(scopedRule);
      }
      if (!scopedRule.rules.includes(finding.id)) {
        scopedRule.rules.push(finding.id);
        guardConfigChanged = true;
        logger.log(`  ✔ Exceção restrita adicionada: ${finding.path} [${finding.id}]`);
      }
    } else if (action === 'block') {
      const pattern = finding.path;
      if (!guardConfig.blockPaths.includes(pattern)) {
        guardConfig.blockPaths.push(pattern);
        guardConfigChanged = true;
        logger.log(`  ✔ Adicionado a blockPaths: ${pattern}`);
      }
    } else if (action === 'unstage') {
      toUnstage.push(finding.path);
      logger.log(`  ✔ Marcado para remover do stage: ${finding.path}`);
    } else if (action === 'ignore') {
      allowWarnings = true;
      logger.log(`  ✔ Aviso ignorado: ${finding.path}`);
    }
  }

  if (guardConfigChanged) {
    try {
      fs.writeFileSync(guardPath, `${JSON.stringify(guardConfig, null, 2)}\n`, 'utf8');
      logger.log('\n✔ git-guard.json atualizado.');
    } catch (err) {
      logger.error(`Não foi possível salvar git-guard.json: ${err.message}`);
      return { ok: false, allowWarnings: false };
    }
  }

  if (toUnstage.length > 0) {
    try {
      unstage(gitRoot, toUnstage);
      logger.log(`✔ Removidos do stage: ${toUnstage.join(', ')}`);
    } catch (err) {
      logger.error(`Falha ao remover do stage: ${err.message}`);
      return { ok: false, allowWarnings: false };
    }
  }

  return { ok: true, allowWarnings };
}

function findLatestRelevantPlan(gitRoot) {
  const candidates = [
    path.join(gitRoot, '.aioson', 'plans'),
    path.join(gitRoot, 'plans')
  ];

  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    const entries = fs.readdirSync(dir)
      .map((name) => {
        const full = path.join(dir, name);
        try {
          const stat = fs.statSync(full);
          return { name, full, mtime: stat.mtime };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);

    for (const entry of entries) {
      const manifest = path.join(entry.full, 'manifest.md');
      if (fs.existsSync(manifest)) {
        try {
          return fs.readFileSync(manifest, 'utf8');
        } catch {
          // ignore read errors
        }
      }
    }
  }

  return null;
}

function isPrepStale(prep) {
  if (!prep || !prep.generatedAt) return true;
  const generated = new Date(prep.generatedAt).getTime();
  const now = Date.now();
  return Number.isNaN(generated) || now - generated > 30 * 60 * 1000;
}

function wasPrepCommitted(prep) {
  return Boolean(prep && prep.committedAt);
}

function canReusePrep(prep, guardMode, snapshot) {
  return Boolean(prep && prep.ready && prep.guardMode === guardMode
    && !isPrepStale(prep) && !wasPrepCommitted(prep)
    && snapshot.indexTree && prep.indexTree === snapshot.indexTree && prep.head === snapshot.head);
}

const QUIET_LOGGER = { log: () => {}, error: () => {} };

// What a caller acts on: the verdict, the findings and the remedy. The
// per-file inspection list (every staged path with its suppressed notices)
// outgrew an agent's tool output and the findings drowned in it.
function compactGuard(guard) {
  if (!guard || typeof guard !== 'object') return guard;
  const { files, suppressed, stagedFiles, ...rest } = guard;
  return { ...rest, suppressedCount: Array.isArray(suppressed) ? suppressed.length : 0 };
}

// A rename is one decision. Restoring just its destination leaves a deletion
// behind. Use NUL records so whitespace and literal pathspecs stay intact.
function unstage(gitRoot, paths) {
  const files = new Set(paths);
  const entries = runGit(gitRoot, ['diff', '--cached', '--find-renames', '--diff-filter=R', '--name-status', '-z']).split('\0');
  for (let i = 0; i + 2 < entries.length; i += 3) {
    const from = entries[i + 1];
    const to = entries[i + 2];
    if (files.has(to)) files.add(from);
  }
  try {
    runGit(gitRoot, ['rev-parse', '--verify', '-q', 'HEAD']);
  } catch (error) {
    if (error.status !== 1) throw error;
    return runGit(gitRoot, ['--literal-pathspecs', 'rm', '--cached', '-q', '--', ...files]);
  }
  return runGit(gitRoot, ['--literal-pathspecs', 'restore', '--staged', '--', ...files]);
}

/**
 * `--hold-flagged`: a flagged file leaves the stage (the working tree keeps
 * it) and is reported, so the rest of the stage still commits and the person
 * decides the held file later — the run never stops on it. A quality finding
 * is never held back: its remedy is a refactor, and committing without the
 * file would split one change in two. Returns null when nothing can be held.
 */
async function holdBackFlagged(gitRoot, projectDir, guardResult, allowWarnings) {
  const findings = [...(guardResult.errors || []), ...(guardResult.warnings || [])];
  if (findings.length === 0 || findings.some((finding) => finding.type === 'quality')) return null;
  const byPath = new Map();
  for (const finding of findings) {
    const entry = byPath.get(finding.path) || { path: finding.path, findings: [] };
    entry.findings.push({ id: finding.id, type: finding.type, severity: finding.severity, line: finding.line, reason: finding.reason });
    byPath.set(finding.path, entry);
  }
  unstage(gitRoot, [...byPath.keys()]);
  const checked = await guardStableStage(gitRoot, projectDir, allowWarnings);
  // The first guard run set a failing exit code; the stage it judged is gone.
  if (checked.guard && checked.guard.ok) process.exitCode = 0;
  return { heldBack: [...byPath.values()], checked };
}

const GUARD_ATTEMPTS = 3;

/**
 * The guard judges the stage it reads. A file staged while it runs (a second
 * chat on the folder, an editor's git integration) must not ride on that
 * verdict into commit:apply, so the stage is snapshotted before the guard and
 * must be the same after it; when it moved, the guard runs again on the new
 * stage. Returns { guard, snapshot }; guard is null when git cannot write the
 * index as a tree or the stage never held still (snapshot.problem says which).
 */
async function guardStableStage(gitRoot, projectDir, allowWarnings) {
  const exitCode = process.exitCode;
  let snapshot = readIndexSnapshot(gitRoot);
  for (let attempt = 0; attempt < GUARD_ATTEMPTS && snapshot.indexTree; attempt += 1) {
    process.exitCode = exitCode;
    const guard = await runGitGuard({ args: [projectDir], options: { json: true, allowWarnings }, logger: QUIET_LOGGER });
    const after = readIndexSnapshot(gitRoot);
    if (sameIndexSnapshot(snapshot, after)) return { guard, snapshot };
    snapshot = after;
  }
  if (!snapshot.indexTree) return { guard: null, snapshot };
  return { guard: null, snapshot: { ...snapshot, indexTree: null, problem: { error: 'stage_unstable' } } };
}

const INDEX_PROBLEM_MESSAGES = {
  index_locked: (problem) => `Outro processo git segura ${problem.lockPath || 'o index.lock'} (um editor, outro chat ou um git que caiu): espere ele terminar — ou apague o arquivo se nenhum git estiver rodando — e rode o commit:prepare de novo.`,
  index_unmerged: () => 'O index tem entradas em conflito: resolva o conflito e coloque o resultado no stage antes do commit:prepare.',
  stage_unstable: () => 'O stage mudou enquanto o guard o inspecionava (outro processo está colocando arquivos no stage): espere ele terminar e rode o commit:prepare de novo.',
  index_unreadable: (problem) => `O git não conseguiu gravar o index como árvore${problem.detail ? `: ${problem.detail}` : ''}.`
};

// A prep is only ready with the tree the guard inspected: commit:apply compares
// it to the stage it is about to commit.
function indexFailure(ctx, snapshot) {
  const problem = (snapshot && snapshot.problem) || { error: 'index_unreadable' };
  const describe = INDEX_PROBLEM_MESSAGES[problem.error] || INDEX_PROBLEM_MESSAGES.index_unreadable;
  const failure = { ok: false, error: problem.error, message: describe(problem), lockPath: problem.lockPath, gitRoot: ctx.gitRoot, stagedFiles: ctx.stagedFiles, ready: false };
  if (!ctx.jsonMode) {
    ctx.logger.error(failure.message);
    process.exitCode = 1;
  }
  return failure;
}

// The guard did not pass on the stage as it is: report it (JSON, no TTY), or
// let the person resolve each finding and judge the stage again.
async function resolveGuardFailure(ctx, guardResult, heldBack) {
  const { gitRoot, projectDir, jsonMode, logger, stagedFiles } = ctx;
  if (jsonMode) {
    return { failure: { ok: false, error: 'guard_failed', message: 'aioson git:guard bloqueou o commit. Corrija os problemas antes de continuar.', gitRoot, guard: compactGuard(guardResult), heldBack, stagedFiles, ready: false } };
  }
  if (!ctx.interactive) {
    logger.error('aioson git:guard bloqueou o commit. Corrija os problemas antes de continuar.');
    if (guardResult.errors && guardResult.errors.length > 0) {
      logger.error('Erros:');
      guardResult.errors.forEach((e) => logger.error(`  - ${e.path}: ${e.reason} [${e.id}]`));
    }
    if (guardResult.warnings && guardResult.warnings.length > 0) {
      logger.error('Avisos:');
      guardResult.warnings.forEach((w) => logger.error(`  - ${w.path}: ${w.reason} [${w.id}]`));
    }
    process.exitCode = 1;
    return { failure: { ok: false, error: 'guard_failed', message: 'guard bloqueou', gitRoot, guard: guardResult, stagedFiles, ready: false } };
  }

  logger.log('\n⚠ git:guard encontrou problemas. Você pode resolver cada um agora:');
  const resolution = await resolveGuardFindings(gitRoot, guardResult, logger);
  if (!resolution.ok) {
    process.exitCode = 1;
    return { failure: { ok: false, error: 'guard_resolution_cancelled', message: 'Resolução cancelada pelo usuário.', gitRoot, stagedFiles, ready: false } };
  }
  const checked = await guardStableStage(gitRoot, projectDir, ctx.allowWarnings || resolution.allowWarnings);
  if (checked.guard && !checked.guard.ok) {
    logger.error('\n✖ git:guard ainda bloqueado após resolução:');
    (checked.guard.errors || []).forEach((e) => logger.error(`  [ERRO] ${e.path}: ${e.reason}`));
    (checked.guard.warnings || []).forEach((w) => logger.error(`  [AVISO] ${w.path}: ${w.reason}`));
    process.exitCode = 1;
    return { failure: { ok: false, error: 'guard_failed', message: 'guard ainda bloqueado após resolução', gitRoot, guard: checked.guard, stagedFiles, ready: false } };
  }
  if (checked.guard) process.exitCode = 0;
  return { checked };
}

// Guard → hold-back → resolution. Returns the verdict with the snapshot of the
// exact stage it judged, or the failure to return.
async function runGuardPhase(ctx) {
  let checked = await guardStableStage(ctx.gitRoot, ctx.projectDir, ctx.allowWarnings);
  let heldBack = [];
  if (checked.guard && !checked.guard.ok && ctx.holdFlagged) {
    const held = await holdBackFlagged(ctx.gitRoot, ctx.projectDir, checked.guard, ctx.allowWarnings);
    if (held) ({ checked, heldBack } = held);
  }
  if (checked.guard && !checked.guard.ok) {
    const resolved = await resolveGuardFailure(ctx, checked.guard, heldBack);
    if (resolved.failure) return resolved;
    checked = resolved.checked;
  }
  if (!checked.guard || !checked.snapshot.indexTree) return { failure: indexFailure(ctx, checked.snapshot) };
  return { guardResult: checked.guard, snapshot: checked.snapshot, heldBack };
}

function readOptional(filePath) {
  try {
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  } catch {
    return null;
  }
}

/**
 * The generated files git still versions here (lib/generated-files.js), keyed
 * by the path `git status` prints, which starts at the repository root.
 */
function readVersionedGenerated(gitRoot, projectDir) {
  let prefix = '';
  try {
    prefix = runGit(projectDir, ['rev-parse', '--show-prefix']).trim();
  } catch {
    prefix = '';
  }
  return new Map(listVersionedGenerated(projectDir).map((item) => [`${prefix}${item.path}`, item.path]));
}

/**
 * Takes generated files out of the commit's content: the ones the caller chose
 * to stage or already staged, or every one with --untrack-generated. A new
 * version of a report is never committed; its removal from git is.
 */
function untrackGenerated({ generated, lanes, staged, all, projectDir, jsonMode, logger }) {
  const chosen = all
    ? [...generated.keys()]
    : [...new Set([...lanes.tracked, ...staged])].filter((filePath) => generated.has(filePath));
  if (chosen.length === 0) return { lanes, untracked: [], error: null };
  const result = stopVersioning(projectDir, chosen.map((filePath) => generated.get(filePath)));
  const leaving = new Set(chosen);
  if (result.ok && !jsonMode) {
    logger.log(`${chosen.length} arquivo(s) que o aioson regrava sozinho saem do versionamento neste commit (continuam no disco):`);
    chosen.slice(0, 10).forEach((filePath) => logger.log(`  - ${filePath}`));
  }
  return {
    lanes: { ...lanes, tracked: lanes.tracked.filter((filePath) => !leaving.has(filePath)) },
    untracked: result.ok ? chosen : [],
    error: result.ok ? null : result.error
  };
}

function untrackFailure(gitRoot, error, { jsonMode, logger }) {
  const failure = { ok: false, error: 'git_rm_cached_failed', message: `git rm --cached failed: ${error}`, gitRoot, ready: false };
  if (jsonMode) return failure;
  logger.error(failure.message);
  process.exitCode = 1;
  return failure;
}

// The context the message is written from: staged diff, recent log, and the
// project's pulse and plan (under the project, which a monorepo nests).
function collectCommitContext(gitRoot, projectDir = gitRoot) {
  let diff = '';
  try {
    // A deleted file is its name: its former lines are not what the message
    // describes, and a removed report alone is thousands of them.
    diff = runGit(gitRoot, ['diff', '--staged', '--irreversible-delete']);
  } catch (error) {
    diff = `// error reading diff: ${error.message}`;
  }
  let recentLog = [];
  try {
    recentLog = runGit(gitRoot, ['log', '-n', '3', '--oneline']).split('\n').filter(Boolean);
  } catch {
    recentLog = [];
  }
  return {
    diff,
    recentLog,
    projectPulse: readOptional(path.join(projectDir, '.aioson', 'context', 'project-pulse.md')),
    relevantPlan: findLatestRelevantPlan(projectDir)
  };
}

async function runCommitPrepare({ args, options, logger }) {
  const projectDir = resolveTargetDir(args);
  const explicitOperands = (Array.isArray(args) ? args.slice(1) : []).map((value) => String(value)).filter(Boolean);
  const jsonMode = Boolean(options.json);
  const stagedOnly = Boolean(options['staged-only'] || options.stagedOnly);
  const agentSafe = Boolean(options['agent-safe'] || options.agentSafe);
  const requestedMode = String(options.mode || '').trim().toLowerCase();
  const validModes = new Set(['', 'guarded', 'trusted', 'headless']);
  if (!validModes.has(requestedMode)) {
    const failure = {
      ok: false,
      error: 'invalid_mode',
      message: 'Invalid commit preparation mode. Use guarded, trusted, or headless.',
      mode: requestedMode,
      ready: false
    };
    if (jsonMode) return failure;
    logger.error(failure.message);
    process.exitCode = 1;
    return failure;
  }
  if (agentSafe && requestedMode && requestedMode !== 'headless') {
    const failure = {
      ok: false,
      error: 'agent_safe_requires_headless',
      message: 'Agent-safe commit preparation requires headless mode.',
      mode: requestedMode,
      requiredMode: 'headless',
      ready: false
    };
    if (jsonMode) return failure;
    logger.error(failure.message);
    process.exitCode = 1;
    return failure;
  }
  const guardMode = agentSafe ? 'headless' : (requestedMode || 'guarded');
  const allowGuardWarnings = guardMode === 'trusted';
  const headlessMode = guardMode === 'headless';
  const nonInteractive = jsonMode || Boolean(options['non-interactive'] || options.nonInteractive) || agentSafe;
  const hasTty = Boolean(process.stdin && process.stdin.isTTY && process.stdout && process.stdout.isTTY);
  const interactiveSelectionAllowed = !nonInteractive && hasTty && !headlessMode;

  let gitRoot;
  try {
    gitRoot = resolveGitRoot(projectDir);
  } catch (error) {
    const failure = {
      ok: false,
      error: 'not_a_git_repository',
      message: `Unable to find git root in ${projectDir}: ${error.message}`
    };
    if (jsonMode) return failure;
    logger.error(failure.message);
    process.exitCode = 1;
    return failure;
  }

  // The prep belongs to the project (a project in a monorepo subfolder keeps
  // its own .aioson/, and its .gitignore covers the prep there).
  const prepDir = path.join(projectDir, '.aioson', 'context');
  const prepPath = path.join(prepDir, 'commit-prep.json');

  const { staged, unstaged, untracked } = parseGitStatusShort(gitRoot);

  let existingPrep = null;
  try {
    existingPrep = JSON.parse(fs.readFileSync(prepPath, 'utf8'));
  } catch {
    existingPrep = null;
  }

  if (stagedOnly && canReusePrep(existingPrep, guardMode, readIndexSnapshot(gitRoot))) {
    if (!jsonMode) {
      logger.log('Reutilizando commit-prep.json existente e válido.');
    }
    return {
      ok: true,
      gitRoot,
      prepPath,
      reused: true,
      stagedCount: Array.isArray(existingPrep.stagedFiles) ? existingPrep.stagedFiles.length : 0,
      guardOk: Boolean(existingPrep.guard && existingPrep.guard.ok),
      guardMode,
      ready: true
    };
  }
  const allModified = [...new Set([...unstaged, ...untracked])];
  // Tracked files that also match an ignore rule: git status lists them, a
  // plain `git add -- <path>` refuses them and stages nothing. Surfaced as an
  // advisory (never a block) and staged through the update lane below.
  const trackedIgnored = new Set(listTrackedIgnoredPaths(gitRoot).filter((p) => unstaged.includes(p) || staged.includes(p)));

  const versionedGenerated = readVersionedGenerated(gitRoot, projectDir);
  const untrackAll = Boolean(options['untrack-generated'] || options.untrackGenerated);

  let filesToStage = [];
  let stagingLanes = { tracked: [], untracked: [] };
  let unmatchedOperands = [];
  const excludedByGuard = [];

  if (stagedOnly) {
    filesToStage = [];
    if (!jsonMode) {
      logger.log('Modo --staged-only: usando apenas arquivos já no stage.');
    }
  } else if (explicitOperands.length > 0) {
    // Explicit operands are explicit staging: allowed in every mode, including
    // agent-safe/headless, because nothing interactive happens.
    const resolved = resolveExplicitPaths(explicitOperands, { unstaged, untracked });
    unmatchedOperands = resolved.unmatched;
    let guardConfigState = { config: {} };
    try {
      guardConfigState = await loadGuardConfig(gitRoot);
    } catch (err) {
      logger.error(`Aviso: git-guard.json inválido (${err.message}). Usando regras padrão.`);
    }
    const keep = (list) => list.filter((filePath) => {
      if (versionedGenerated.has(filePath)) return true;
      const verdict = evaluatePathRules(filePath, guardConfigState.config);
      if (verdict.blocked.length === 0) return true;
      excludedByGuard.push({ path: filePath, reason: verdict.blocked.map((b) => b.reason).join('; '), ids: verdict.blocked.map((b) => b.id) });
      return false;
    });
    stagingLanes = { tracked: keep(resolved.tracked), untracked: keep(resolved.untracked) };
    filesToStage = [...stagingLanes.tracked, ...stagingLanes.untracked];
    if (!jsonMode) {
      if (unmatchedOperands.length > 0) logger.log(`Sem alterações para: ${unmatchedOperands.join(', ')}`);
      excludedByGuard.forEach((item) => logger.log(`Excluído pelo git-guard: ${item.path} — ${item.reason}`));
    }
    if (filesToStage.length === 0 && staged.length === 0) {
      const failure = {
        ok: false,
        error: 'no_matching_paths',
        message: 'Nenhum dos caminhos informados tem alterações para colocar no stage.',
        gitRoot,
        operands: explicitOperands,
        unmatched: unmatchedOperands,
        excludedByGuard,
        ready: false
      };
      if (jsonMode) return failure;
      logger.error(failure.message);
      process.exitCode = 1;
      return failure;
    }
  } else if (allModified.length > 0 && !untrackAll) {
    if (!jsonMode) {
      logger.log('Arquivos modificados ou não rastreados encontrados:');
    }

    if (!interactiveSelectionAllowed) {
      const failure = {
        ok: false,
        error: headlessMode ? 'explicit_staging_required_in_headless' : 'explicit_staging_required',
        message: headlessMode
          ? 'Modo agent-safe/headless não pode abrir seleção interativa de arquivos. Faça stage explícito antes de continuar ou rode com --staged-only se quiser usar somente o stage atual.'
          : 'Modo não interativo sem TTY não pode abrir seleção de arquivos. Faça stage explícito antes de continuar ou rode com --staged-only.',
        gitRoot,
        stagedFiles: staged,
        unstagedFiles: unstaged,
        untrackedFiles: untracked,
        modifiedFiles: allModified,
        suggestedCommands: headlessMode
          ? [
              'git add -- <explicit-paths>',
              'aioson commit:prepare . --agent-safe --staged-only --mode=headless'
            ]
          : [
              'git add -- <explicit-paths>',
              'aioson commit:prepare . --staged-only'
            ],
        ready: false,
        nonInteractive: true,
        agentSafe,
        mode: requestedMode || null
      };
      if (jsonMode) return failure;
      logger.error(failure.message);
      logger.error('Comandos sugeridos:');
      failure.suggestedCommands.forEach((command) => logger.error(`  ${command}`));
      process.exitCode = 1;
      return failure;
    }

    // Pre-load git-guard config so the picker can pre-evaluate each candidate
    // path. This catches IDE configs (.idea, .vscode), build artifacts
    // (node_modules, dist, target, __pycache__), and other commonly-leaked
    // dirs BEFORE staging — they show up locked in the picker with the reason
    // attached, instead of slipping through git add . and getting caught at
    // commit time.
    let guardConfigState = { config: {} };
    try {
      guardConfigState = await loadGuardConfig(gitRoot);
    } catch (err) {
      // Bad config: warn but proceed with no extra rules. Default rules still apply.
      logger.error(`Aviso: git-guard.json inválido (${err.message}). Usando regras padrão.`);
    }

    const selected = await promptFileSelectionPicker(unstaged, untracked, guardConfigState.config, trackedIgnored);
    if (selected === null) {
      const cancelResult = { ok: false, error: 'cancelled_by_user', message: 'Operação cancelada pelo usuário.' };
      if (jsonMode) return cancelResult;
      logger.log('Cancelado.');
      return cancelResult;
    }
    filesToStage = selected;
    const untrackedSet = new Set(untracked);
    stagingLanes = {
      tracked: selected.filter((p) => !untrackedSet.has(p)),
      untracked: selected.filter((p) => untrackedSet.has(p))
    };
  }

  const untracking = untrackGenerated({ generated: versionedGenerated, lanes: stagingLanes, staged, all: untrackAll, projectDir, jsonMode, logger });
  if (untracking.error) return untrackFailure(gitRoot, untracking.error, { jsonMode, logger });
  stagingLanes = untracking.lanes;
  filesToStage = filesToStage.filter((filePath) => !untracking.untracked.includes(filePath));
  const generatedVersioned = versionedGenerated.size - untracking.untracked.length;

  if (filesToStage.length > 0) {
    const staging = await stagePaths(gitRoot, stagingLanes);
    if (!staging.ok) {
      const failure = {
        ok: false,
        error: 'git_add_failed',
        message: staging.message,
        gitRoot,
        lane: staging.lane,
        exitStatus: staging.exitStatus,
        gitMessage: staging.gitMessage,
        failedPaths: staging.failedPaths,
        stagedBeforeFailure: staging.staged,
        ignoredPathsRefused: staging.ignoredPathsRefused,
        indexLock: staging.indexLock,
        ready: false
      };
      if (jsonMode) return failure;
      logger.error(failure.message);
      if (staging.staged.length > 0) logger.error(`Já no stage antes da falha: ${staging.staged.length} caminho(s).`);
      const shown = staging.failedPaths.slice(0, 8).join(', ');
      const rest = staging.failedPaths.length > 8 ? ` … +${staging.failedPaths.length - 8}` : '';
      logger.error(`Falhou ao adicionar (${staging.lane}): ${shown}${rest}`);
      process.exitCode = 1;
      return failure;
    }
    if (!jsonMode) {
      logger.log(`Adicionados ao stage: ${filesToStage.join(', ')}`);
    }
  }

  const stagedTrackedIgnored = [...trackedIgnored]
    .filter((p) => !versionedGenerated.has(p) && (filesToStage.includes(p) || staged.includes(p)));
  if (!jsonMode && stagedTrackedIgnored.length > 0) {
    logger.log(`\n⚠ ${stagedTrackedIgnored.length} arquivo(s) rastreado(s) batem com o .gitignore (política "não comitar"):`);
    stagedTrackedIgnored.slice(0, 10).forEach((p) => logger.log(`  - ${p}`));
    logger.log(`  Para parar de versionar: git rm -r --cached -- ${stagedTrackedIgnored.slice(0, 10).join(' ')}`);
  }

  // Re-read staged files after add
  const afterAddStatus = parseGitStatusShort(gitRoot);
  const stagedFiles = afterAddStatus.staged;

  if (stagedFiles.length === 0) {
    const emptyResult = {
      ok: false,
      error: 'no_staged_files',
      message: 'Nenhum arquivo no stage para commit.',
      gitRoot,
      stagedFiles: [],
      unstagedFiles: afterAddStatus.unstaged,
      untrackedFiles: afterAddStatus.untracked,
      ready: false
    };
    if (jsonMode) return emptyResult;
    logger.error(emptyResult.message);
    process.exitCode = 1;
    return emptyResult;
  }

  const guardPhase = await runGuardPhase({
    gitRoot, projectDir, jsonMode, logger, stagedFiles,
    allowWarnings: allowGuardWarnings, holdFlagged: Boolean(options['hold-flagged']), interactive: interactiveSelectionAllowed
  });
  if (guardPhase.failure) return guardPhase.failure;
  const { guardResult, snapshot, heldBack } = guardPhase;

  // Re-read staged files — resolution may have unstaged some
  const finalStagedFiles = parseGitStatusShort(gitRoot).staged;

  const prep = {
    generatedAt: new Date().toISOString(),
    gitRoot,
    // What commit:apply checks before it commits: the stage the guard judged,
    // snapshotted before the guard ran — a file staged after it is a new stage.
    indexTree: snapshot.indexTree,
    head: snapshot.head,
    guardMode,
    preparationMode: agentSafe ? 'agent_safe' : stagedOnly ? 'staged_only' : interactiveSelectionAllowed ? 'interactive' : 'non_interactive',
    status: {
      staged,
      unstaged,
      untracked,
      filesToStage
    },
    advisories: {
      untrackedGenerated: untracking.untracked,
      generatedVersioned,
      trackedIgnored: stagedTrackedIgnored,
      unmatchedOperands,
      excludedByGuard,
      heldBack
    },
    stagedFiles: finalStagedFiles,
    guard: compactGuard(guardResult),
    ...collectCommitContext(gitRoot, projectDir),
    ready: true
  };

  fs.mkdirSync(prepDir, { recursive: true });
  fs.writeFileSync(prepPath, JSON.stringify(prep, null, 2), 'utf8');

  if (!jsonMode) {
    logger.log(`\n✔ Commit prep pronto. Dados salvos em: ${prepPath}`);
    logger.log(`  Arquivos no stage: ${finalStagedFiles.length}`);
    logger.log(`  Guard: passou`);
    logger.log(`  Diff: ${prep.diff.split('\n').length} linhas`);
    logger.log(`\nAgora ative @committer — ele usará esses dados sem gastar tokens em exploração.`);
  }

  return {
    ok: true,
    gitRoot,
    prepPath,
    stagedCount: finalStagedFiles.length,
    guardOk: true,
    guardMode,
    untrackedGenerated: untracking.untracked,
    generatedVersioned,
    trackedIgnored: stagedTrackedIgnored,
    unmatchedOperands,
    excludedByGuard,
    heldBack,
    ready: true
  };
}

module.exports = { runCommitPrepare };
