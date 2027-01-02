'use strict';

const { writeThrough } = require('./lib/console-write');
const { parseArgv } = require('./parser');
const { createTranslator, normalizeLocale } = require('./i18n');

// A command module loads on its first call: one CLI invocation — and every
// hook event — pays for the command it runs, not for all of them up front.
// Each loader destructures the names it binds right at the require, so static
// analysis still sees which exports of the module are in use: a bare
// `() => require(x)` reads as "every export used" and hides the dead ones.
function lazy(load) {
  let mod = null;
  const get = () => (mod ||= load());
  return new Proxy({}, { get: (_, name) => (...args) => get()[name](...args) });
}
const { runInit } = lazy(() => { const { runInit } = require('./commands/init'); return { runInit }; });
const { runInstall } = lazy(() => { const { runInstall } = require('./commands/install'); return { runInstall }; });
const { runSetup } = lazy(() => { const { runSetup } = require('./commands/setup'); return { runSetup }; });
const { runUpdate } = lazy(() => { const { runUpdate } = require('./commands/update'); return { runUpdate }; });
const { runInfo } = lazy(() => { const { runInfo } = require('./commands/info'); return { runInfo }; });
const { runDoctorCommand } = lazy(() => { const { runDoctorCommand } = require('./commands/doctor'); return { runDoctorCommand }; });
const { runI18nAdd } = lazy(() => { const { runI18nAdd } = require('./commands/i18n-add'); return { runI18nAdd }; });
const { runAgentsList, runAgentPrompt } = lazy(() => { const { runAgentsList, runAgentPrompt } = require('./commands/agents'); return { runAgentsList, runAgentPrompt }; });
const { runContextValidate } = lazy(() => { const { runContextValidate } = require('./commands/context-validate'); return { runContextValidate }; });
const { runContextDigest } = lazy(() => { const { runContextDigest } = require('./commands/context-digest'); return { runContextDigest }; });
const { runContextPack } = lazy(() => { const { runContextPack } = require('./commands/context-pack'); return { runContextPack }; });
const { runContextSelect } = lazy(() => { const { runContextSelect } = require('./commands/context-select'); return { runContextSelect }; });
const { runContextBrief } = lazy(() => { const { runContextBrief } = require('./commands/context-brief'); return { runContextBrief }; });
const { runRulesLint } = lazy(() => { const { runRulesLint } = require('./commands/rules-lint'); return { runRulesLint }; });
const { runContextEvalsCommand } = lazy(() => { const { runContextEvalsCommand } = require('./commands/context-evals'); return { runContextEvalsCommand }; });
const { runContextUsageCommand } = lazy(() => { const { runContextUsageCommand } = require('./commands/context-usage'); return { runContextUsageCommand }; });
const { runContextLoad } = lazy(() => { const { runContextLoad } = require('./commands/context-load'); return { runContextLoad }; });
const { runChainAudit } = lazy(() => { const { runChainAudit } = require('./commands/chain-audit'); return { runChainAudit }; });
const {
  runChainClaim,
  runChainList,
  runChainReconcile,
  runChainRelease,
  runChainResolve
} = lazy(() => { const { runChainClaim, runChainList, runChainReconcile, runChainRelease, runChainResolve } = require('./commands/chain-work'); return { runChainClaim, runChainList, runChainReconcile, runChainRelease, runChainResolve }; });
const { runMemorySearch } = lazy(() => { const { runMemorySearch } = require('./commands/memory-search'); return { runMemorySearch }; });
const { runMemoryArchive } = lazy(() => { const { runMemoryArchive } = require('./commands/memory-archive'); return { runMemoryArchive }; });
const { runMemoryRestore } = lazy(() => { const { runMemoryRestore } = require('./commands/memory-restore'); return { runMemoryRestore }; });
const { runMemoryTrim } = lazy(() => { const { runMemoryTrim } = require('./commands/memory-trim'); return { runMemoryTrim }; });
const { runSetupContext } = lazy(() => { const { runSetupContext } = require('./commands/setup-context'); return { runSetupContext }; });
const { runLocaleApply } = lazy(() => { const { runLocaleApply } = require('./commands/locale-apply'); return { runLocaleApply }; });
const { runSmokeTest } = lazy(() => { const { runSmokeTest } = require('./commands/smoke'); return { runSmokeTest }; });
const { runMcpInit } = lazy(() => { const { runMcpInit } = require('./commands/mcp-init'); return { runMcpInit }; });
const { runScoutPrep } = lazy(() => { const { runScoutPrep } = require('./commands/scout-prep'); return { runScoutPrep }; });
const { runScoutValidate } = lazy(() => { const { runScoutValidate } = require('./commands/scout-validate'); return { runScoutValidate }; });
const { runScoutCommit } = lazy(() => { const { runScoutCommit } = require('./commands/scout-commit'); return { runScoutCommit }; });
const { runMcpDoctor } = lazy(() => { const { runMcpDoctor } = require('./commands/mcp-doctor'); return { runMcpDoctor }; });
const { runPackageTest } = lazy(() => { const { runPackageTest } = require('./commands/package-e2e'); return { runPackageTest }; });
const { runWorkflowPlan } = lazy(() => { const { runWorkflowPlan } = require('./commands/workflow-plan'); return { runWorkflowPlan }; });
const { runWorkflowNext } = lazy(() => { const { runWorkflowNext } = require('./commands/workflow-next'); return { runWorkflowNext }; });
const { runWorkflowStatus } = lazy(() => { const { runWorkflowStatus } = require('./commands/workflow-status'); return { runWorkflowStatus }; });
const { runWorkflowHeal } = lazy(() => { const { runWorkflowHeal } = require('./commands/workflow-heal'); return { runWorkflowHeal }; });
const { runWorkflowHarden } = lazy(() => { const { runWorkflowHarden } = require('./commands/workflow-harden'); return { runWorkflowHarden }; });
const { runParallelInit } = lazy(() => { const { runParallelInit } = require('./commands/parallel-init'); return { runParallelInit }; });
const { runParallelDoctor } = lazy(() => { const { runParallelDoctor } = require('./commands/parallel-doctor'); return { runParallelDoctor }; });
const { runParallelAssign } = lazy(() => { const { runParallelAssign } = require('./commands/parallel-assign'); return { runParallelAssign }; });
const { runParallelStatus } = lazy(() => { const { runParallelStatus } = require('./commands/parallel-status'); return { runParallelStatus }; });
const { runParallelMerge } = lazy(() => { const { runParallelMerge } = require('./commands/parallel-merge'); return { runParallelMerge }; });
const { runParallelGuard } = lazy(() => { const { runParallelGuard } = require('./commands/parallel-guard'); return { runParallelGuard }; });
const { runTestAgents } = lazy(() => { const { runTestAgents } = require('./commands/test-agents'); return { runTestAgents }; });
const { runLocaleDiff } = lazy(() => { const { runLocaleDiff } = require('./commands/locale-diff'); return { runLocaleDiff }; });
const { runQaDoctor } = lazy(() => { const { runQaDoctor } = require('./commands/qa-doctor'); return { runQaDoctor }; });
const { runQaInit } = lazy(() => { const { runQaInit } = require('./commands/qa-init'); return { runQaInit }; });
const { runQaRun } = lazy(() => { const { runQaRun } = require('./commands/qa-run'); return { runQaRun }; });
const { runBrowserRun, runBrowserSnapshot } = lazy(() => { const { runBrowserRun, runBrowserSnapshot } = require('./commands/browser-run'); return { runBrowserRun, runBrowserSnapshot }; });
const { runQaScan } = lazy(() => { const { runQaScan } = require('./commands/qa-scan'); return { runQaScan }; });
const { runQaReport } = lazy(() => { const { runQaReport } = require('./commands/qa-report'); return { runQaReport }; });
const { runPentesterReport, runPentesterCoverage } = lazy(() => { const { runPentesterReport, runPentesterCoverage } = require('./commands/pentester-report'); return { runPentesterReport, runPentesterCoverage }; });
const { runPentesterLedger } = lazy(() => { const { runPentesterLedger } = require('./commands/pentester-ledger'); return { runPentesterLedger }; });
const { runWebMap } = lazy(() => { const { runWebMap } = require('./commands/web-map'); return { runWebMap }; });
const { runWebScrape } = lazy(() => { const { runWebScrape } = require('./commands/web-scrape'); return { runWebScrape }; });
const { runWebSave } = lazy(() => { const { runWebSave } = require('./commands/web-save'); return { runWebSave }; });
const { runWebExtract } = lazy(() => { const { runWebExtract } = require('./commands/web-extract'); return { runWebExtract }; });
const { runWebDiscover } = lazy(() => { const { runWebDiscover } = require('./commands/web-discover'); return { runWebDiscover }; });
const { runWebCollect } = lazy(() => { const { runWebCollect } = require('./commands/web-collect'); return { runWebCollect }; });
const { runScanProject } = lazy(() => { const { runScanProject } = require('./commands/scan-project'); return { runScanProject }; });
const { runSecurityScan } = lazy(() => { const { runSecurityScan } = require('./commands/security-scan'); return { runSecurityScan }; });
const { runSecurityAudit } = lazy(() => { const { runSecurityAudit } = require('./commands/security-audit'); return { runSecurityAudit }; });
const { runReviewFeature } = lazy(() => { const { runReviewFeature } = require('./commands/review-feature'); return { runReviewFeature }; });
const { runReviewPrepare, runReviewCheck, runReviewStatus } = lazy(() => { const { runReviewPrepare, runReviewCheck, runReviewStatus } = require('./commands/review-intelligence'); return { runReviewPrepare, runReviewCheck, runReviewStatus }; });
const { runConfig } = lazy(() => { const { runConfig } = require('./commands/config'); return { runConfig }; });
const { runGenomeDoctor } = lazy(() => { const { runGenomeDoctor } = require('./commands/genome-doctor'); return { runGenomeDoctor }; });
const { runGenomeApprove } = lazy(() => { const { runGenomeApprove } = require('./commands/genome-approve'); return { runGenomeApprove }; });
const { runGenomeMigrate } = lazy(() => { const { runGenomeMigrate } = require('./commands/genome-migrate'); return { runGenomeMigrate }; });
const { runSquadStatus } = lazy(() => { const { runSquadStatus } = require('./commands/squad-status'); return { runSquadStatus }; });
const { runSquadDoctor } = lazy(() => { const { runSquadDoctor } = require('./commands/squad-doctor'); return { runSquadDoctor }; });
const { runSquadRepairGenomes } = lazy(() => { const { runSquadRepairGenomes } = require('./commands/squad-repair-genomes'); return { runSquadRepairGenomes }; });
const { runSquadValidate } = lazy(() => { const { runSquadValidate } = require('./commands/squad-validate'); return { runSquadValidate }; });
const { runSquadGateway } = lazy(() => { const { runSquadGateway } = require('./commands/squad-gateway'); return { runSquadGateway }; });
const { runSquadEval } = lazy(() => { const { runSquadEval } = require('./commands/squad-eval'); return { runSquadEval }; });
const { runSquadPilotApprove } = lazy(() => { const { runSquadPilotApprove } = require('./commands/squad-pilot-approve'); return { runSquadPilotApprove }; });
const { runSquadRoleScan } = lazy(() => { const { runSquadRoleScan } = require('./commands/squad-role-scan'); return { runSquadRoleScan }; });
const { runSquadPlaybook } = lazy(() => { const { runSquadPlaybook } = require('./commands/squad-playbook'); return { runSquadPlaybook }; });
const { runSquadExport } = lazy(() => { const { runSquadExport } = require('./commands/squad-export'); return { runSquadExport }; });
const { runSquadPipeline } = lazy(() => { const { runSquadPipeline } = require('./commands/squad-pipeline'); return { runSquadPipeline }; });
const { runSquadSession } = lazy(() => { const { runSquadSession } = require('./commands/squad-session'); return { runSquadSession }; });
const { runSquadAgentCreate } = lazy(() => { const { runSquadAgentCreate } = require('./commands/squad-agent-create'); return { runSquadAgentCreate }; });
const { runSquadInvestigate } = lazy(() => { const { runSquadInvestigate } = require('./commands/squad-investigate'); return { runSquadInvestigate }; });
const { runImplementationPlan } = lazy(() => { const { runImplementationPlan } = require('./commands/implementation-plan'); return { runImplementationPlan }; });
const { runFeatureClosure } = lazy(() => { const { runFeatureClosure } = require('./commands/feature-closure'); return { runFeatureClosure }; });
const { runSquadPlan } = lazy(() => { const { runSquadPlan } = require('./commands/squad-plan'); return { runSquadPlan }; });
const { runSquadLearning } = lazy(() => { const { runSquadLearning } = require('./commands/squad-learning'); return { runSquadLearning }; });
const { runLearning } = lazy(() => { const { runLearning } = require('./commands/learning'); return { runLearning }; });
const { runSquadDashboard } = lazy(() => { const { runSquadDashboard } = require('./commands/squad-dashboard'); return { runSquadDashboard }; });
const { runSquadWorker } = lazy(() => { const { runSquadWorker } = require('./commands/squad-worker'); return { runSquadWorker }; });
const { runSquadDaemon } = lazy(() => { const { runSquadDaemon } = require('./commands/squad-daemon'); return { runSquadDaemon }; });
const { runSquadMcp } = lazy(() => { const { runSquadMcp } = require('./commands/squad-mcp'); return { runSquadMcp }; });
const { runSquadRoi } = lazy(() => { const { runSquadRoi } = require('./commands/squad-roi'); return { runSquadRoi }; });
const { runSquadScore } = lazy(() => { const { runSquadScore } = require('./commands/squad-score'); return { runSquadScore }; });
const { runSquadProcesses } = lazy(() => { const { runSquadProcesses } = require('./commands/squad-processes'); return { runSquadProcesses }; });
const { runSquadWorktrees, runSquadMerge } = lazy(() => { const { runSquadWorktrees, runSquadMerge } = require('./commands/squad-worktrees'); return { runSquadWorktrees, runSquadMerge }; });
const { runSquadRecovery } = lazy(() => { const { runSquadRecovery } = require('./commands/squad-recovery'); return { runSquadRecovery }; });
const { runSquadDeploy } = lazy(() => { const { runSquadDeploy } = require('./commands/squad-deploy'); return { runSquadDeploy }; });
const { runSquadWebhook } = lazy(() => { const { runSquadWebhook } = require('./commands/squad-webhook'); return { runSquadWebhook }; });
const { runSquadBus } = lazy(() => { const { runSquadBus } = require('./commands/squad-bus'); return { runSquadBus }; });
const { runSquadAutorun } = lazy(() => { const { runSquadAutorun } = require('./commands/squad-autorun'); return { runSquadAutorun }; });
const { runSquadDependencyGraph } = lazy(() => { const { runSquadDependencyGraph } = require('./commands/squad-dependency-graph'); return { runSquadDependencyGraph }; });
const { runSquadToolRegister } = lazy(() => { const { runSquadToolRegister } = require('./commands/squad-tool-register'); return { runSquadToolRegister }; });
const { runSquadReview } = lazy(() => { const { runSquadReview } = require('./commands/squad-review'); return { runSquadReview }; });
const { runAgentAudit } = lazy(() => { const { runAgentAudit } = require('./commands/agent-audit'); return { runAgentAudit }; });
const { runSkillAudit } = lazy(() => { const { runSkillAudit } = require('./commands/skill-audit'); return { runSkillAudit }; });
const { isQualityCommand, runQualityCommand } = lazy(() => { const { isQualityCommand, runQualityCommand } = require('./commands/quality'); return { isQualityCommand, runQualityCommand }; });
const { runBriefGen } = lazy(() => { const { runBriefGen } = require('./commands/brief-gen'); return { runBriefGen }; });
const { runHarnessInit, runHarnessValidate, runHarnessApplyValidation, runHarnessRecovery } = lazy(() => { const { runHarnessInit, runHarnessValidate, runHarnessApplyValidation, runHarnessRecovery } = require('./commands/harness'); return { runHarnessInit, runHarnessValidate, runHarnessApplyValidation, runHarnessRecovery }; });
const { runVerifyGate } = lazy(() => { const { runVerifyGate } = require('./commands/verify-gate'); return { runVerifyGate }; });
const {
  runRuntimeInit,
  runRuntimeIngest,
  runRuntimeTaskStart,
  runRuntimeStart,
  runRuntimeUpdate,
  runRuntimeTaskFinish,
  runRuntimeFinish,
  runRuntimeTaskFail,
  runRuntimeFail,
  runRuntimeStatus,
  runRuntimeLog,
  runAgentDone,
  runAgentRecover,
  runRuntimeSessionStart,
  runRuntimeSessionLog,
  runRuntimeSessionFinish,
  runRuntimeSessionStatus,
  runDeliver,
  runOutputStrategyExport,
  runOutputStrategyImport,
  runDevlogSync,
  runRuntimeStorage,
  runRuntimePrune,
  runRuntimeCompact
} = lazy(() => { const { runRuntimeInit, runRuntimeIngest, runRuntimeTaskStart, runRuntimeStart, runRuntimeUpdate, runRuntimeTaskFinish, runRuntimeFinish, runRuntimeTaskFail, runRuntimeFail, runRuntimeStatus, runRuntimeLog, runAgentDone, runAgentRecover, runRuntimeSessionStart, runRuntimeSessionLog, runRuntimeSessionFinish, runRuntimeSessionStatus, runDeliver, runOutputStrategyExport, runOutputStrategyImport, runDevlogSync, runRuntimeStorage, runRuntimePrune, runRuntimeCompact } = require('./commands/runtime'); return { runRuntimeInit, runRuntimeIngest, runRuntimeTaskStart, runRuntimeStart, runRuntimeUpdate, runRuntimeTaskFinish, runRuntimeFinish, runRuntimeTaskFail, runRuntimeFail, runRuntimeStatus, runRuntimeLog, runAgentDone, runAgentRecover, runRuntimeSessionStart, runRuntimeSessionLog, runRuntimeSessionFinish, runRuntimeSessionStatus, runDeliver, runOutputStrategyExport, runOutputStrategyImport, runDevlogSync, runRuntimeStorage, runRuntimePrune, runRuntimeCompact }; });
const {
  runLiveStart,
  runRuntimeEmit,
  runLiveHandoff,
  runLiveStatus,
  runLiveClose,
  runLiveList
} = lazy(() => { const { runLiveStart, runRuntimeEmit, runLiveHandoff, runLiveStatus, runLiveClose, runLiveList } = require('./commands/live'); return { runLiveStart, runRuntimeEmit, runLiveHandoff, runLiveStatus, runLiveClose, runLiveList }; });
const {
  runToolCapabilities,
} = lazy(() => { const { runToolCapabilities } = require('./commands/tool-capabilities'); return { runToolCapabilities }; });
const { runHostSignature } = lazy(() => { const { runHostSignature } = require('./commands/host-signature'); return { runHostSignature }; });
const { runScaffoldComplete } = lazy(() => { const { runScaffoldComplete } = require('./commands/scaffold-complete'); return { runScaffoldComplete }; });
const {
  runCloudImportSquad,
  runCloudImportGenome,
  runCloudPublishGenome,
  runCloudPublishSquad
} = lazy(() => { const { runCloudImportSquad, runCloudImportGenome, runCloudPublishGenome, runCloudPublishSquad } = require('./commands/cloud'); return { runCloudImportSquad, runCloudImportGenome, runCloudPublishGenome, runCloudPublishSquad }; });
const {
  runRuntimeBackup,
  runRuntimeRestore
} = lazy(() => { const { runRuntimeBackup, runRuntimeRestore } = require('./commands/backup'); return { runRuntimeBackup, runRuntimeRestore }; });
const {
  runSkillInstall,
  runSkillList,
  runSkillRemove
} = lazy(() => { const { runSkillInstall, runSkillList, runSkillRemove } = require('./commands/skill'); return { runSkillInstall, runSkillList, runSkillRemove }; });
const { runDesignHybridOptions } = lazy(() => { const { runDesignHybridOptions } = require('./commands/design-hybrid-options'); return { runDesignHybridOptions }; });
const { runBackupLocal } = lazy(() => { const { runBackupLocal } = require('./commands/backup-local-cmd'); return { runBackupLocal }; });
const { runRecoveryGenerate, runRecoveryShow } = lazy(() => { const { runRecoveryGenerate, runRecoveryShow } = require('./commands/recovery'); return { runRecoveryGenerate, runRecoveryShow }; });
const { runContextMonitor } = lazy(() => { const { runContextMonitor } = require('./commands/context-monitor'); return { runContextMonitor }; });
const { runContextSearch, runContextSearchIndex } = lazy(() => { const { runContextSearch, runContextSearchIndex } = require('./commands/context-search'); return { runContextSearch, runContextSearchIndex }; });
const { runContextGuard } = lazy(() => { const { runContextGuard } = require('./commands/context-guard'); return { runContextGuard }; });
const { runContextCacheList, runContextCacheSave, runContextCacheRestore, runContextCacheCleanup } = lazy(() => { const { runContextCacheList, runContextCacheSave, runContextCacheRestore, runContextCacheCleanup } = require('./commands/context-cache'); return { runContextCacheList, runContextCacheSave, runContextCacheRestore, runContextCacheCleanup }; });
const { runSandboxExec } = lazy(() => { const { runSandboxExec } = require('./commands/sandbox'); return { runSandboxExec }; });
const { runAgentLoad, runAgentShardIndex } = lazy(() => { const { runAgentLoad, runAgentShardIndex } = require('./commands/agent-loader'); return { runAgentLoad, runAgentShardIndex }; });
const { runLearningEvolve, runLearningApply } = lazy(() => { const { runLearningEvolve, runLearningApply } = require('./commands/learning-evolve'); return { runLearningEvolve, runLearningApply }; });
const { runLearningRollback } = lazy(() => { const { runLearningRollback } = require('./commands/learning-rollback'); return { runLearningRollback }; });
const { runToolRegistry } = lazy(() => { const { runToolRegistry } = require('./commands/tool-registry-cmd'); return { runToolRegistry }; });
const { runHealth } = lazy(() => { const { runHealth } = require('./commands/health'); return { runHealth }; });
const { runContextHealth } = lazy(() => { const { runContextHealth } = require('./commands/context-health'); return { runContextHealth }; });
const { runHygieneScan } = lazy(() => { const { runHygieneScan } = require('./commands/hygiene-scan'); return { runHygieneScan }; });
const { runEvidencePrune } = lazy(() => { const { runEvidencePrune } = require('./commands/evidence-prune'); return { runEvidencePrune }; });
const { runStorageTriage } = lazy(() => { const { runStorageTriage } = require('./commands/storage-triage'); return { runStorageTriage }; });
const { runContextTrim } = lazy(() => { const { runContextTrim } = require('./commands/context-trim'); return { runContextTrim }; });
const { runHooksEmit } = lazy(() => { const { runHooksEmit } = require('./commands/hooks-emit'); return { runHooksEmit }; });
const { runHooksRecap } = lazy(() => { const { runHooksRecap } = require('./commands/hooks-recap'); return { runHooksRecap }; });
const { runHooksInstall, runHooksUninstall } = lazy(() => { const { runHooksInstall, runHooksUninstall } = require('./commands/hooks-install'); return { runHooksInstall, runHooksUninstall }; });
const { runSessionGuard } = lazy(() => { const { runSessionGuard } = require('./commands/session-guard'); return { runSessionGuard }; });
const { runDevlogProcess } = lazy(() => { const { runDevlogProcess } = require('./commands/devlog-process'); return { runDevlogProcess }; });
const { runDevlogWatch } = lazy(() => { const { runDevlogWatch } = require('./commands/devlog-watch'); return { runDevlogWatch }; });
const { runDevlogExportBrains } = lazy(() => { const { runDevlogExportBrains } = require('./commands/devlog-export-brains'); return { runDevlogExportBrains }; });
const { runBrainQuery } = lazy(() => { const { runBrainQuery } = require('./commands/brain-query'); return { runBrainQuery }; });
const {
  runMemoryStatus,
  runMemorySummary,
  runMemoryReflectPrepare,
  runMemoryReflectCommit
} = lazy(() => { const { runMemoryStatus, runMemorySummary, runMemoryReflectPrepare, runMemoryReflectCommit } = require('./commands/memory'); return { runMemoryStatus, runMemorySummary, runMemoryReflectPrepare, runMemoryReflectCommit }; });
const { runNotify } = lazy(() => { const { runNotify } = require('./commands/notify'); return { runNotify }; });
const { runSpecSync } = lazy(() => { const { runSpecSync } = require('./commands/spec-sync'); return { runSpecSync }; });
const { runSpecStatus } = lazy(() => { const { runSpecStatus } = require('./commands/spec-status'); return { runSpecStatus }; });
const { runSpecCheckpoint } = lazy(() => { const { runSpecCheckpoint } = require('./commands/spec-checkpoint'); return { runSpecCheckpoint }; });
const { runSpecTasks } = lazy(() => { const { runSpecTasks } = require('./commands/spec-tasks'); return { runSpecTasks }; });
const { runLearningExport } = lazy(() => { const { runLearningExport } = require('./commands/learning-export'); return { runLearningExport }; });
const { runRunnerRun } = lazy(() => { const { runRunnerRun } = require('./commands/runner-run'); return { runRunnerRun }; });
const { runRunnerQueue } = lazy(() => { const { runRunnerQueue } = require('./commands/runner-queue'); return { runRunnerQueue }; });
const { runRunnerPlan } = lazy(() => { const { runRunnerPlan } = require('./commands/runner-plan'); return { runRunnerPlan }; });
const { runRunnerDaemon } = lazy(() => { const { runRunnerDaemon } = require('./commands/runner-daemon'); return { runRunnerDaemon }; });
const { runPreflight } = lazy(() => { const { runPreflight } = require('./commands/preflight'); return { runPreflight }; });
const { runClassify } = lazy(() => { const { runClassify } = require('./commands/classify'); return { runClassify }; });
const { runPrototypeCheck } = lazy(() => { const { runPrototypeCheck } = require('./commands/prototype-check'); return { runPrototypeCheck }; });
const { runVerifyImplementation } = lazy(() => { const { runVerifyImplementation } = require('./commands/verify-implementation'); return { runVerifyImplementation }; });
const { runVerificationPlan } = lazy(() => { const { runVerificationPlan } = require('./commands/verification-plan'); return { runVerificationPlan }; });
const { runAgentExecution } = lazy(() => { const { runAgentExecution } = require('./commands/agent-execution'); return { runAgentExecution }; });
const { runExecution } = lazy(() => { const { runExecution } = require('./commands/execution'); return { runExecution }; });
const { runDelegationPlan, runDelegationRun } = lazy(() => { const { runDelegationPlan, runDelegationRun } = require('./commands/delegation'); return { runDelegationPlan, runDelegationRun }; });
const { runSizing } = lazy(() => { const { runSizing } = require('./commands/sizing'); return { runSizing }; });
const { runDetectTestRunner } = lazy(() => { const { runDetectTestRunner } = require('./commands/detect-test-runner'); return { runDetectTestRunner }; });
const { runPulseUpdate } = lazy(() => { const { runPulseUpdate } = require('./commands/pulse-update'); return { runPulseUpdate }; });
const { runAgentEpilogue } = lazy(() => { const { runAgentEpilogue } = require('./commands/agent-epilogue'); return { runAgentEpilogue }; });
const { runStateSave, runStateReset } = lazy(() => { const { runStateSave, runStateReset } = require('./commands/state-save'); return { runStateSave, runStateReset }; });
const { runOpIdentity } = lazy(() => { const { runOpIdentity } = require('./commands/op-identity'); return { runOpIdentity }; });
const { runOpCapture } = lazy(() => { const { runOpCapture } = require('./commands/op-capture'); return { runOpCapture }; });
const { runObserve, runObservationList, runObservationResolve, runObservationRoute } = lazy(() => { const { runObserve, runObservationList, runObservationResolve, runObservationRoute } = require('./commands/observe'); return { runObserve, runObservationList, runObservationResolve, runObservationRoute }; });
const { runOutcomeRecord, runOutcomeReport, runOutcomeFeedback } = lazy(() => { const { runOutcomeRecord, runOutcomeReport, runOutcomeFeedback } = require('./commands/outcome'); return { runOutcomeRecord, runOutcomeReport, runOutcomeFeedback }; });
const { runOutcomeShare } = lazy(() => { const { runOutcomeShare } = require('./commands/outcome-share'); return { runOutcomeShare }; });
const { runOpPromote } = lazy(() => { const { runOpPromote } = require('./commands/op-promote'); return { runOpPromote }; });
const { runOpForget } = lazy(() => { const { runOpForget } = require('./commands/op-forget'); return { runOpForget }; });
const { runOpList } = lazy(() => { const { runOpList } = require('./commands/op-list'); return { runOpList }; });
const { runOpProfile } = lazy(() => { const { runOpProfile } = require('./commands/op-profile'); return { runOpProfile }; });
const { runOpShow } = lazy(() => { const { runOpShow } = require('./commands/op-show'); return { runOpShow }; });
const { runOpReinforce } = lazy(() => { const { runOpReinforce } = require('./commands/op-reinforce'); return { runOpReinforce }; });
const { runOpMigrate } = lazy(() => { const { runOpMigrate } = require('./commands/op-migrate'); return { runOpMigrate }; });
const { runFeatureClose } = lazy(() => { const { runFeatureClose } = require('./commands/feature-close'); return { runFeatureClose }; });
const { runFeatureArchive, runFeatureSweep } = lazy(() => { const { runFeatureArchive, runFeatureSweep } = require('./commands/feature-archive'); return { runFeatureArchive, runFeatureSweep }; });
const { runFeatureTrace } = lazy(() => { const { runFeatureTrace } = require('./commands/feature-trace'); return { runFeatureTrace }; });
const { runQaReaders } = lazy(() => { const { runQaReaders } = require('./commands/qa-readers'); return { runQaReaders }; });
const { runWorktreeCopies } = lazy(() => { const { runWorktreeCopies } = require('./commands/worktree-copies'); return { runWorktreeCopies }; });
const { runCorrectionLanes } = lazy(() => { const { runCorrectionLanes } = require('./commands/correction-lanes'); return { runCorrectionLanes }; });
const { runFeatureDiff } = lazy(() => { const { runFeatureDiff } = require('./commands/feature-diff'); return { runFeatureDiff }; });
const { runWorkflowMode } = lazy(() => { const { runWorkflowMode } = require('./commands/workflow-mode'); return { runWorkflowMode }; });
const { runGenomeApply } = lazy(() => { const { runGenomeApply } = require('./commands/genome-apply'); return { runGenomeApply }; });
const { runSetupDetect } = lazy(() => { const { runSetupDetect } = require('./commands/setup-detect'); return { runSetupDetect }; });
const { runProfilerCoverage } = lazy(() => { const { runProfilerCoverage } = require('./commands/profiler-coverage'); return { runProfilerCoverage }; });
const { runFeatureExport } = lazy(() => { const { runFeatureExport } = require('./commands/feature-export'); return { runFeatureExport }; });
const { runFeatureCurrent } = lazy(() => { const { runFeatureCurrent } = require('./commands/feature-current'); return { runFeatureCurrent }; });
const { runFeatureList } = lazy(() => { const { runFeatureList } = require('./commands/feature-list'); return { runFeatureList }; });
const { runFeatureRegister, runFeatureTidy } = lazy(() => { const { runFeatureRegister, runFeatureTidy } = require('./commands/feature-registry'); return { runFeatureRegister, runFeatureTidy }; });
const { runFeatureTriage } = lazy(() => { const { runFeatureTriage } = require('./commands/feature-triage'); return { runFeatureTriage }; });
const { runDossierInit, runDossierShow, runDossierAddFinding, runDossierAddCodemap, runDossierLinkRule, runDossierCompact } = lazy(() => { const { runDossierInit, runDossierShow, runDossierAddFinding, runDossierAddCodemap, runDossierLinkRule, runDossierCompact } = require('./commands/dossier'); return { runDossierInit, runDossierShow, runDossierAddFinding, runDossierAddCodemap, runDossierLinkRule, runDossierCompact }; });
const { runDossierAddResearch } = lazy(() => { const { runDossierAddResearch } = require('./commands/dossier-add-research'); return { runDossierAddResearch }; });
const { runDossierAudit } = lazy(() => { const { runDossierAudit } = require('./commands/dossier-audit'); return { runDossierAudit }; });
const { runDevResumeData } = lazy(() => { const { runDevResumeData } = require('./commands/dev-resume'); return { runDevResumeData }; });
const { runDevProgress } = lazy(() => { const { runDevProgress } = require('./commands/dev-progress'); return { runDevProgress }; });
const { runSessionKickoff } = lazy(() => { const { runSessionKickoff } = require('./commands/session-kickoff'); return { runSessionKickoff }; });
const { runPhaseNext } = lazy(() => { const { runPhaseNext } = require('./commands/phase-next'); return { runPhaseNext }; });
const { runPhaseRun } = lazy(() => { const { runPhaseRun } = require('./commands/phase-run'); return { runPhaseRun }; });
const { runPlayDb } = lazy(() => { const { runPlayDb } = require('./commands/play-db'); return { runPlayDb }; });
const { runRevisionOpen, runRevisionList, runRevisionResolve } = lazy(() => { const { runRevisionOpen, runRevisionList, runRevisionResolve } = require('./commands/revision'); return { runRevisionOpen, runRevisionList, runRevisionResolve }; });
const { runAcTestAudit } = lazy(() => { const { runAcTestAudit } = require('./commands/ac-test-audit'); return { runAcTestAudit }; });
const { runSddBenchmark } = lazy(() => { const { runSddBenchmark } = require('./commands/sdd-benchmark'); return { runSddBenchmark }; });
const { runBenchmarkBootstrap } = lazy(() => { const { runBenchmarkBootstrap } = require('./commands/benchmark-bootstrap'); return { runBenchmarkBootstrap }; });
const { runGateCheck } = lazy(() => { const { runGateCheck } = require('./commands/gate-check'); return { runGateCheck }; });
const { runGateApprove } = lazy(() => { const { runGateApprove } = require('./commands/gate-approve'); return { runGateApprove }; });
const { runArtifactValidate } = lazy(() => { const { runArtifactValidate } = require('./commands/artifact-validate'); return { runArtifactValidate }; });
const { runWorkflowExecute } = lazy(() => { const { runWorkflowExecute } = require('./commands/workflow-execute'); return { runWorkflowExecute }; });
const { runReviewCycle } = lazy(() => { const { runReviewCycle } = require('./commands/review-cycle'); return { runReviewCycle }; });
const { runRunnerQueueFromPlan } = lazy(() => { const { runRunnerQueueFromPlan } = require('./commands/runner-queue-from-plan'); return { runRunnerQueueFromPlan }; });
const { runLearningAutoPromote } = lazy(() => { const { runLearningAutoPromote } = require('./commands/learning-auto-promote'); return { runLearningAutoPromote }; });
const { runBriefValidate } = lazy(() => { const { runBriefValidate } = require('./commands/brief-validate'); return { runBriefValidate }; });
const { runIntakeAsk } = lazy(() => { const { runIntakeAsk } = require('./commands/intake-ask'); return { runIntakeAsk }; });
const { runPreflightContext } = lazy(() => { const { runPreflightContext } = require('./commands/preflight-context'); return { runPreflightContext }; });
const { runContextCompact } = lazy(() => { const { runContextCompact } = require('./commands/context-compact'); return { runContextCompact }; });
const { runSquadScaffold } = lazy(() => { const { runSquadScaffold } = require('./commands/squad-scaffold'); return { runSquadScaffold }; });
const { runSquadPreflight } = lazy(() => { const { runSquadPreflight } = require('./commands/squad-preflight'); return { runSquadPreflight }; });
const { runSquadRuntime } = lazy(() => { const { runSquadRuntime } = require('./commands/squad-runtime'); return { runSquadRuntime }; });
const { runSquadUsage } = lazy(() => { const { runSquadUsage } = require('./commands/squad-usage'); return { runSquadUsage }; });
const { runPatternDetect } = lazy(() => { const { runPatternDetect } = require('./commands/pattern-detect'); return { runPatternDetect }; });
const { runSelfLoop } = lazy(() => { const { runSelfLoop } = require('./commands/self-implement-loop'); return { runSelfLoop }; });
const { runSquadCard } = lazy(() => { const { runSquadCard } = require('./commands/squad-card'); return { runSquadCard }; });
const { runAgentExportSkill } = lazy(() => { const { runAgentExportSkill } = require('./commands/agent-export-skill'); return { runAgentExportSkill }; });
const { runGitGuard } = lazy(() => { const { runGitGuard } = require('./commands/git-guard'); return { runGitGuard }; });
const { runCommitPrepare } = lazy(() => { const { runCommitPrepare } = require('./commands/commit-prepare'); return { runCommitPrepare }; });
const { runCommitApply } = lazy(() => { const { runCommitApply } = require('./commands/commit-apply'); return { runCommitApply }; });
const { runAuthLogin, runAuthLogout, runAuthStatus } = lazy(() => { const { runAuthLogin, runAuthLogout, runAuthStatus } = require('./commands/auth'); return { runAuthLogin, runAuthLogout, runAuthStatus }; });
const { runWorkspaceInit, runWorkspaceStatus, runWorkspaceOpen } = lazy(() => { const { runWorkspaceInit, runWorkspaceStatus, runWorkspaceOpen } = require('./commands/workspace'); return { runWorkspaceInit, runWorkspaceStatus, runWorkspaceOpen }; });
const { runGenomePublish, runGenomeInstallStore, runGenomeInstall, runGenomeList, runGenomeRemove } = lazy(() => { const { runGenomePublish, runGenomeInstallStore, runGenomeInstall, runGenomeList, runGenomeRemove } = require('./commands/store-genome'); return { runGenomePublish, runGenomeInstallStore, runGenomeInstall, runGenomeList, runGenomeRemove }; });
const { runSkillPublish, runSkillInstallStore, runSkillListRemote } = lazy(() => { const { runSkillPublish, runSkillInstallStore, runSkillListRemote } = require('./commands/store-skill'); return { runSkillPublish, runSkillInstallStore, runSkillListRemote }; });
const { runSquadPublish, runSquadInstall, runSquadGrant, runSquadList } = lazy(() => { const { runSquadPublish, runSquadInstall, runSquadGrant, runSquadList } = require('./commands/store-squad'); return { runSquadPublish, runSquadInstall, runSquadGrant, runSquadList }; });
const { runSystemPackage, runSystemPublish, runSystemList, runSystemInstall } = lazy(() => { const { runSystemPackage, runSystemPublish, runSystemList, runSystemInstall } = require('./commands/store-system'); return { runSystemPackage, runSystemPublish, runSystemList, runSystemInstall }; });
const { runBriefingApprove, runBriefingUnapprove, runBriefingReview, runBriefingApplyFeedback, runBriefingFeedback } = lazy(() => { const { runBriefingApprove, runBriefingUnapprove, runBriefingReview, runBriefingApplyFeedback, runBriefingFeedback } = require('./commands/briefing'); return { runBriefingApprove, runBriefingUnapprove, runBriefingReview, runBriefingApplyFeedback, runBriefingFeedback }; });
const { runBriefingSources } = lazy(() => { const { runBriefingSources } = require('./commands/briefing-sources'); return { runBriefingSources }; });
const { runBriefingAttach } = lazy(() => { const { runBriefingAttach } = require('./commands/briefing-attach'); return { runBriefingAttach }; });
const { runReadOutline, runReadSection, runReadFind } = lazy(() => { const { runReadOutline, runReadSection, runReadFind } = require('./commands/read'); return { runReadOutline, runReadSection, runReadFind }; });
const { runBriefingMigrateLineage } = lazy(() => { const { runBriefingMigrateLineage } = require('./commands/briefing-migrate-lineage'); return { runBriefingMigrateLineage }; });
const {
  runExplorationAddRun,
  runExplorationConfigure,
  runExplorationInit,
  runExplorationIntake,
  runExplorationPromote,
  runExplorationRecord,
  runExplorationReferences,
  runExplorationReview,
  runExplorationRun,
  runExplorationScan,
  runExplorationSelect,
  runExplorationStatus,
  runExplorationValidate
} = lazy(() => { const { runExplorationAddRun, runExplorationConfigure, runExplorationInit, runExplorationIntake, runExplorationPromote, runExplorationRecord, runExplorationReferences, runExplorationReview, runExplorationRun, runExplorationScan, runExplorationSelect, runExplorationStatus, runExplorationValidate } = require('./commands/exploration'); return { runExplorationAddRun, runExplorationConfigure, runExplorationInit, runExplorationIntake, runExplorationPromote, runExplorationRecord, runExplorationReferences, runExplorationReview, runExplorationRun, runExplorationScan, runExplorationSelect, runExplorationStatus, runExplorationValidate }; });
const { runCompressAgents } = lazy(() => { const { runCompressAgents } = require('./commands/compress-agents'); return { runCompressAgents }; });
const { runRulesCheck } = lazy(() => { const { runRulesCheck } = require('./commands/rules-check'); return { runRulesCheck }; });
const { runJevJudge } = lazy(() => { const { runJevJudge } = require('./commands/jev-judge'); return { runJevJudge }; });
const { runJevReview } = lazy(() => { const { runJevReview } = require('./commands/jev-review'); return { runJevReview }; });
const { runJevAgentReview } = lazy(() => { const { runJevAgentReview } = require('./commands/jev-agent-review'); return { runJevAgentReview }; });
const { runAuditCode } = lazy(() => { const { runAuditCode } = require('./commands/audit-code'); return { runAuditCode }; });
const { runRuleNew, runDocNew } = lazy(() => { const { runRuleNew, runDocNew } = require('./commands/rule-new'); return { runRuleNew, runDocNew }; });
const { runVerifyArtifact } = lazy(() => { const { runVerifyArtifact } = require('./commands/verify-artifact'); return { runVerifyArtifact }; });
const { runDeliveryParity } = lazy(() => { const { runDeliveryParity } = require('./commands/delivery-parity'); return { runDeliveryParity }; });
const { runDesignSeed } = lazy(() => { const { runDesignSeed } = require('./commands/design-seed'); return { runDesignSeed }; });
const { runHarnessApprove, runHarnessReject } = lazy(() => { const { runHarnessApprove, runHarnessReject } = require('./commands/harness-gate'); return { runHarnessApprove, runHarnessReject }; });
const { runHarnessStatus } = lazy(() => { const { runHarnessStatus } = require('./commands/harness-status'); return { runHarnessStatus }; });
const { runHarnessCheck } = lazy(() => { const { runHarnessCheck } = require('./commands/harness-check'); return { runHarnessCheck }; });
const { runHarnessRetro } = lazy(() => { const { runHarnessRetro } = require('./commands/harness-retro'); return { runHarnessRetro }; });
const { runHarnessRetroPromote } = lazy(() => { const { runHarnessRetroPromote } = require('./commands/harness-retro-promote'); return { runHarnessRetroPromote }; });
const { runHarnessPreview } = lazy(() => { const { runHarnessPreview } = require('./commands/harness-preview'); return { runHarnessPreview }; });
const { runFeatureSummary, runFeatureAcknowledge } = lazy(() => { const { runFeatureSummary, runFeatureAcknowledge } = require('./commands/feature-summary'); return { runFeatureSummary, runFeatureAcknowledge }; });
const { runDecisionAdd, runDecisionResolve, runDecisionList } = lazy(() => { const { runDecisionAdd, runDecisionResolve, runDecisionList } = require('./commands/decision'); return { runDecisionAdd, runDecisionResolve, runDecisionList }; });
const { runDecide } = lazy(() => { const { runDecide } = require('./commands/decide'); return { runDecide }; });
const { runSpecAnalyze } = lazy(() => { const { runSpecAnalyze } = require('./commands/spec-analyze'); return { runSpecAnalyze }; });
const { runForgeCompile } = lazy(() => { const { runForgeCompile } = require('./commands/forge-compile'); return { runForgeCompile }; });

const JSON_SUPPORTED_COMMANDS = new Set([
  'squad',
  'init',
  'install',
  'setup',
  'update',
  'i18n:add',
  'i18n-add',
  'agents',
  'agent:prompt',
  'agent-prompt',
  'agent:help',
  'agent-help',
  'agent:invoke',
  'agent-invoke',
  'agent:epilogue',
  'agent-epilogue',
  'setup:context',
  'setup-context',
  'locale:apply',
  'locale-apply',
  'info',
  'doctor',
  'context:validate',
  'context-validate',
  'context:digest',
  'context-digest',
  'context:pack',
  'context-pack',
  'context:select',
  'context-select',
  'context:brief',
  'context-brief',
  'context:guard',
  'context-guard',
  'rules:lint',
  'rules-lint',
  'rules:check',
  'rules-check',
  'context:evals',
  'context-evals',
  'context:usage',
  'context-usage',
  'context:load',
  'context-load',
  'chain:audit',
  'chain-audit',
  'chain:list',
  'chain-list',
  'chain:claim',
  'chain-claim',
  'chain:resolve',
  'chain-resolve',
  'chain:release',
  'chain-release',
  'chain:reconcile',
  'chain-reconcile',
  'test:smoke',
  'test-smoke',
  'test:agents',
  'test-agents',
  'locale:diff',
  'locale-diff',
  'test:package',
  'test-package',
  'workflow:plan',
  'workflow-plan',
  'workflow:next',
  'workflow-next',
  'workflow:status',
  'workflow-status',
  'workflow:heal',
  'workflow-heal',
  'workflow:harden',
  'workflow-harden',
  'agent:next',
  'agent-next',
  'parallel:init',
  'parallel-init',
  'parallel:doctor',
  'parallel-doctor',
  'parallel:assign',
  'parallel-assign',
  'parallel:status',
  'parallel-status',
  'parallel:merge',
  'parallel-merge',
  'parallel:guard',
  'parallel-guard',
  'orchestrator:init',
  'orchestrator-init',
  'orchestrator:doctor',
  'orchestrator-doctor',
  'orchestrator:assign',
  'orchestrator:merge',
  'orchestrator-merge',
  'orchestrator:guard',
  'orchestrator-guard',
  'orchestrator-assign',
  'orchestrator:status',
  'orchestrator-status',
  'mcp:init',
  'mcp-init',
  'mcp:doctor',
  'mcp-doctor',
  'qa:doctor',
  'qa-doctor',
  'qa:init',
  'qa-init',
  'qa:run',
  'qa-run',
  'qa:scan',
  'qa-scan',
  'browser:run',
  'browser-run',
  'browser:snapshot',
  'browser-snapshot',
  'qa:report',
  'qa-report',
  'pentester:report',
  'pentester-report',
  'pentester:coverage',
  'pentester-coverage',
  'pentester:ledger',
  'pentester-ledger',
  'feature:trace',
  'qa:readers',
  'qa-readers',
  'correction:lanes',
  'correction-lanes',
  'worktree:copies',
  'worktree-copies',
  'feature:summary',
  'feature-summary',
  'feature:acknowledge',
  'feature-acknowledge',
  'decision:add',
  'decision-add',
  'decision:resolve',
  'decision-resolve',
  'decision:list',
  'decision-list',
  'decide',
  'feature-trace',
  'feature:diff',
  'feature-diff',
  'workflow:mode',
  'workflow-mode',
  'genome:apply',
  'genome-apply',
  'setup:detect',
  'setup-detect',
  'profiler:coverage',
  'profiler-coverage',
  'web:map',
  'web-map',
  'web:scrape',
  'web-scrape',
  'web:save',
  'web-save',
  'web:extract',
  'web-extract',
  'web:discover',
  'web-discover',
  'web:collect',
  'web-collect',
  'jev:judge',
  'jev-judge',
  'jev:review',
  'jev-review',
  'jev:agent-review',
  'jev-agent-review',
  'scan:project',
  'scan-project',
  'security:scan',
  'security-scan',
  'security:audit',
  'security-audit',
  'audit:code',
  'audit-code',
  'verify:artifact',
  'verify-artifact',
  'delivery:parity',
  'delivery-parity',
  'design:seed',
  'design-seed',
  'rule:new',
  'rule-new',
  'doc:new',
  'doc-new',
  'briefing:sources',
  'briefing-sources',
  'briefing:attach',
  'briefing-attach',
  'read:outline',
  'read-outline',
  'read:section',
  'read-section',
  'read:find',
  'read-find',
  'briefing:review',
  'briefing-review',
  'briefing:apply-feedback',
  'briefing-apply-feedback',
  'briefing:feedback',
  'briefing-feedback',
  'briefing:migrate-lineage',
  'briefing-migrate-lineage',
  'exploration:init',
  'exploration-init',
  'exploration:configure',
  'exploration-configure',
  'exploration:references',
  'exploration-references',
  'exploration:intake',
  'exploration-intake',
  'exploration:scan',
  'exploration-scan',
  'exploration:add-run',
  'exploration-add-run',
  'exploration:record',
  'exploration-record',
  'exploration:validate',
  'exploration-validate',
  'exploration:status',
  'exploration-status',
  'exploration:review',
  'exploration-review',
  'exploration:select',
  'exploration-select',
  'exploration:promote',
  'exploration-promote',
  'exploration:run',
  'exploration-run',
  'review:feature',
  'review-feature',
  'review:prepare',
  'review-prepare',
  'review:check',
  'review-check',
  'review:status',
  'review-status',
  'config',
  'genome:doctor',
  'genome-doctor',
  'genome:approve',
  'genome-approve',
  'genome:migrate',
  'genome-migrate',
  'squad:status',
  'squad-status',
  'squad:doctor',
  'squad-doctor',
  'squad:repair-genomes',
  'squad-repair-genomes',
  'squad:validate',
  'squad-validate',
  'squad:gateway',
  'squad-gateway',
  'squad:eval',
  'squad-eval',
  'squad:pilot-approve',
  'squad-pilot-approve',
  'squad:role-scan',
  'squad-role-scan',
  'squad:playbook',
  'squad-playbook',
  'squad:export',
  'squad-export',
  'squad:pipeline',
  'squad-pipeline',
  'squad:agent-create',
  'squad-agent-create',
  'squad:investigate',
  'squad-investigate',
  'squad:dashboard',
  'squad-dashboard',
  'squad:worker',
  'squad-worker',
  'squad:daemon',
  'squad-daemon',
  'squad:mcp',
  'squad-mcp',
  'squad:mcp:call',
  'squad-mcp-call',
  'squad:roi',
  'squad-roi',
  'squad:score',
  'squad-score',
  'squad:processes',
  'squad-processes',
  'squad:worktrees',
  'squad-worktrees',
  'squad:merge',
  'squad-merge',
  'squad:recovery',
  'squad-recovery',
  'squad:deploy',
  'squad-deploy',
  'squad:webhook',
  'squad-webhook',
  'plan:show',
  'plan:status',
  'plan:checkpoint',
  'plan:stale',
  'plan:register',
  'plan:bind',
  'plan-bind',
  'plan',
  'squad:plan',
  'squad-plan',
  'squad:bus',
  'squad-bus',
  'squad:autorun',
  'squad-autorun',
  'squad:dependency-graph',
  'squad-dependency-graph',
  'squad:tool:register',
  'squad-tool-register',
  'squad:review',
  'squad-review',
  'agent:audit',
  'agent-audit',
  'skill:audit',
  'skill-audit',
  'quality:audit',
  'quality:run',
  'quality:evals',
  'quality:bench',
  'quality-audit',
  'brief:gen',
  'harness:init',
  'harness-init',
  'harness:validate',
  'harness-validate',
  'harness:apply-validation',
  'harness-apply-validation',
  'harness:recovery',
  'harness-recovery',
  'harness:approve',
  'harness-approve',
  'harness:reject',
  'harness-reject',
  'harness:status',
  'harness-status',
  'harness:check',
  'harness-check',
  'harness:retro',
  'harness-retro',
  'harness:retro-promote',
  'harness-retro-promote',
  'harness:preview',
  'harness-preview',
  'brief-gen',
  'verify:gate',
  'verify-gate',
  'brief:validate',
  'brief-validate',
  'intake:ask',
  'intake-ask',
  'preflight:context',
  'preflight-context',
  'context:compact',
  'context-compact',
  'squad:scaffold',
  'squad-scaffold',
  'squad:preflight',
  'squad-preflight',
  'squad:runtime',
  'squad-runtime',
  'squad:usage',
  'squad-usage',
  'squad:agent:create',
  'pattern:detect',
  'pattern-detect',
  'self:loop',
  'self-loop',
  'squad:card',
  'squad-card',
  'git:guard',
  'git-guard',
  'commit:prepare',
  'commit-prepare',
  'commit:apply',
  'commit-apply',
  'agent:export-skill',
  'agent-export-skill',
  'squad:learning',
  'squad-learning',
  'learning',
  'learning:list',
  'learning:stats',
  'learning:promote',
  'learning:evolve',
  'learning-evolve',
  'learning:apply',
  'learning-apply',
  'learning:rollback',
  'learning-rollback',
  'learning:export',
  'learning-export',
  'spec:sync',
  'spec-sync',
  'spec:status',
  'spec-status',
  'spec:checkpoint',
  'spec-checkpoint',
  'spec:tasks',
  'spec-tasks',
  'tool:register',
  'tool-register',
  'tool:list',
  'tool-list',
  'tool:call',
  'tool-call',
  'tool:unregister',
  'tool-unregister',
  'tool:show',
  'tool-show',
  'health',
  'runtime:init',
  'runtime-init',
  'runtime:ingest',
  'runtime-ingest',
  'runtime:task:start',
  'runtime-task-start',
  'runtime:start',
  'runtime-start',
  'runtime:update',
  'runtime-update',
  'runtime:task:finish',
  'runtime-task-finish',
  'runtime:finish',
  'runtime-finish',
  'runtime:task:fail',
  'runtime-task-fail',
  'runtime:fail',
  'runtime-fail',
  'runtime:status',
  'runtime-status',
  'runtime:log',
  'runtime-log',
  'runtime:storage',
  'runtime-storage',
  'runtime:prune',
  'runtime-prune',
  'runtime:compact',
  'runtime-compact',
  'agent:done',
  'agent-done',
  'agent:recover',
  'agent-recover',
  'runtime:session:start',
  'runtime-session-start',
  'runtime:session:log',
  'runtime-session-log',
  'runtime:session:finish',
  'runtime-session-finish',
  'runtime:session:status',
  'runtime-session-status',
  'runtime:emit',
  'runtime-emit',
  'live:start',
  'live-start',
  'live:status',
  'live-status',
  'live:handoff',
  'live-handoff',
  'live:close',
  'live-close',
  'live:list',
  'live-list',
  'tool:capabilities',
  'tool-capabilities',
  'host:signature',
  'host-signature',
  'execution:offer',
  'execution-offer',
  'execution:seed',
  'execution-seed',
  'execution:configure',
  'execution-configure',
  'execution:profiles:validate',
  'execution-profiles-validate',
  'execution:compile',
  'execution-compile',
  'execution:run',
  'execution-run',
  'execution:decide',
  'execution-decide',
  'execution:status',
  'execution-status',
  'execution:dashboard',
  'execution-dashboard',
  'execution:prices',
  'execution-prices',
  'execution:graph',
  'execution-graph',
  'execution:dependencies',
  'execution-dependencies',
  'scaffold:complete',
  'scaffold-complete',
  'deliver',
  'output-strategy:export',
  'output-strategy-export',
  'output-strategy:import',
  'output-strategy-import',
  'cloud:import:squad',
  'cloud-import-squad',
  'cloud:import:genome',
  'cloud-import-genome',
  'cloud:publish:squad',
  'cloud-publish-squad',
  'cloud:publish:genome',
  'cloud-publish-genome',
  'hooks:emit',
  'hooks-emit',
  'hooks:recap',
  'hooks-recap',
  'hooks:install',
  'hooks-install',
  'hooks:uninstall',
  'hooks-uninstall',
  'session:guard',
  'session-guard',
  'devlog:sync',
  'devlog-sync',
  'devlog:process',
  'devlog-process',
  'devlog:watch',
  'devlog-watch',
  'devlog:export-brains',
  'devlog-export-brains',
  'brain:query',
  'brain-query',
  'memory:status',
  'memory-status',
  'memory:summary',
  'memory-summary',
  'memory:search',
  'memory-search',
  'memory:archive',
  'memory-archive',
  'memory:restore',
  'memory-restore',
  'memory:trim',
  'memory-trim',
  'memory:reflect-prepare',
  'memory-reflect-prepare',
  'memory:reflect-commit',
  'memory-reflect-commit',
  'scout:prep',
  'scout-prep',
  'scout:validate',
  'scout-validate',
  'scout:commit',
  'scout-commit',
  'notify',
  'backup:local',
  'backup-local',
  'runtime:backup',
  'runtime-backup',
  'runtime:restore',
  'runtime-restore',
  'skill:install',
  'skill-install',
  'skill:list',
  'skill-list',
  'skill:remove',
  'skill-remove',
  'design-hybrid:options',
  'design-hybrid-options',
  'recovery:generate',
  'recovery-generate',
  'recovery:show',
  'recovery-show',
  'context:monitor',
  'context-monitor',
  'context:health',
  'context-health',
  'hygiene:scan',
  'hygiene-scan',
  'evidence:prune',
  'evidence-prune',
  'storage:triage',
  'storage-triage',
  'context:trim',
  'context-trim',
  'context:search',
  'context-search',
  'context:index',
  'context-index',
  'context:search:index',
  'context-search-index',
  'context:cache',
  'context-cache',
  'context:cache:save',
  'context-cache-save',
  'context:cache:restore',
  'context-cache-restore',
  'context:cache:cleanup',
  'context-cache-cleanup',
  'sandbox:exec',
  'sandbox-exec',
  'agent:load',
  'agent-load',
  'agent:shard:index',
  'agent-shard-index',
  'runner:run',
  'runner-run',
  'runner:queue',
  'runner-queue',
  'runner:plan',
  'runner-plan',
  'runner:daemon',
  'runner-daemon',
  'version',
  '--version',
  '-v',
  'preflight',
  'classify',
  'prototype:check',
  'prototype-check',
  'verify:implementation',
  'verify-implementation',
  'verification:plan',
  'verification-plan',
  'delegation:plan',
  'delegation-plan',
  'delegation:run',
  'delegation-run',
  'agent:execution:init',
  'agent-execution-init',
  'agent:execution:validate',
  'agent-execution-validate',
  'agent:execution:show',
  'agent-execution-show',
  'agent:execution:dispatch',
  'agent-execution-dispatch',
  'agent:execution:resume',
  'agent-execution-resume',
  'agent:execution:status',
  'agent-execution-status',
  'agent:execution:events',
  'agent-execution-events',
  'sizing',
  'detect:test-runner',
  'detect-test-runner',
  'pulse:update',
  'pulse-update',
  'state:save',
  'state-save',
  'state:reset',
  'state-reset',
  'op:identity',
  'op-identity',
  'op:capture',
  'op-capture',
  'op:promote',
  'op-promote',
  'op:forget',
  'op-forget',
  'op:list',
  'op-list',
  'op:profile',
  'op-profile',
  'op:show',
  'op-show',
  'op:reinforce',
  'op-reinforce',
  'op:migrate',
  'op-migrate',
  'observe',
  'observation:list',
  'observation-list',
  'observation:resolve',
  'observation-resolve',
  'observation:route',
  'observation-route',
  'outcome:record',
  'outcome-record',
  'outcome:report',
  'outcome-report',
  'outcome:feedback',
  'outcome-feedback',
  'outcome:share',
  'outcome-share',
  'dev:state:write',
  'dev-state-write',
  'feature:close',
  'feature:closure',
  'feature-closure',
  'feature-close',
  'feature:archive',
  'feature-archive',
  'feature:sweep',
  'feature-sweep',
  'feature:export',
  'feature-export',
  'feature:current',
  'feature-current',
  'feature:list',
  'feature-list',
  'feature:register',
  'feature-register',
  'feature:tidy',
  'feature-tidy',
  'feature:triage',
  'feature-triage',
  'dossier:init',
  'dossier-init',
  'dossier:show',
  'dossier-show',
  'dossier:add-finding',
  'dossier-add-finding',
  'dossier:add-codemap',
  'dossier-add-codemap',
  'dossier:link-rule',
  'dossier-link-rule',
  'dossier:add-research',
  'dossier-add-research',
  'dossier:audit',
  'dossier-audit',
  'dossier:compact',
  'dossier-compact',
  'dev:resume-data',
  'dev-resume-data',
  'dev:progress',
  'dev-progress',
  'session:kickoff',
  'session-kickoff',
  'phase:next',
  'phase-next',
  'phase:run',
  'phase-run',
  'play:db',
  'play-db',
  'revision:open',
  'revision-open',
  'revision:list',
  'revision-list',
  'revision:resolve',
  'revision-resolve',
  'ac:test-audit',
  'ac-test-audit',
  'sdd:benchmark',
  'sdd-benchmark',
  'benchmark:bootstrap',
  'benchmark-bootstrap',
  'gate:check',
  'gate-check',
  'gate:approve',
  'gate-approve',
  'artifact:validate',
  'artifact-validate',
  'spec:analyze',
  'spec-analyze',
  'forge:compile',
  'forge-compile',
  'workflow:execute',
  'workflow-execute',
  'review-cycle:status',
  'review-cycle-status',
  'review-cycle:advance',
  'review-cycle-advance',
  'review-cycle:resolve',
  'review-cycle-resolve',
  'review-cycle:reset',
  'review-cycle-reset',
  'runner:queue:from-plan',
  'runner-queue-from-plan',
  'learning:auto-promote',
  'learning-auto-promote',
  'auth:login',
  'auth-login',
  'auth:logout',
  'auth-logout',
  'auth:status',
  'auth-status',
  'workspace:init',
  'workspace-init',
  'workspace:status',
  'workspace-status',
  'workspace:open',
  'workspace-open',
  'genome:publish',
  'genome-publish',
  'genome:install',
  'genome-install',
  'genome:install:store',
  'genome-install-store',
  'genome:list',
  'genome-list',
  'genome:remove',
  'genome-remove',
  'skill:publish',
  'skill-publish',
  'compress:agents',
  'compress-agents',
  'skill:install:store',
  'skill-install-store',
  'squad:list',
  'squad-list',
  'squad:publish',
  'squad-publish',
  'squad:install',
  'squad-install',
  'squad:grant',
  'squad-grant',
  'system:package',
  'system-package',
  'system:publish',
  'system-publish',
  'system:list',
  'system-list',
  'system:install',
  'system-install',
  'briefing:approve',
  'briefing-approve',
  'briefing:unapprove',
  'briefing-unapprove'
]);

const AGENT_HELP_COMMANDS = new Set([
  'agent:prompt', 'agent-prompt', 'agent:invoke', 'agent-invoke', 'agent:help', 'agent-help'
]);

const DEDICATED_HELP_COMMANDS = new Set([
  'op:identity', 'op-identity',
  'op:capture', 'op-capture',
  'op:promote', 'op-promote',
  'op:forget', 'op-forget',
  'op:list', 'op-list',
  'op:profile', 'op-profile',
  'op:show', 'op-show',
  'op:reinforce', 'op-reinforce',
  'op:migrate', 'op-migrate',
  'observe',
  'observation:list', 'observation-list',
  'observation:resolve', 'observation-resolve',
  'observation:route', 'observation-route'
]);

const LEGACY_DASHBOARD_COMMANDS = new Set([
  'dashboard:init',
  'dashboard-init',
  'dashboard:dev',
  'dashboard-dev',
  'dashboard:open',
  'dashboard-open'
]);

function toText(value) {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : String(value);
}

// A reader that stops early (`| head`, `| Select-Object -First 1`) closes our
// stdout while a command is still writing. That is the reader saying "enough",
// not a failure: end quietly with the exit code the command already has (0
// unless it had failed) instead of a stack trace. Any other error still throws.
// main() and printAgentHelp() set a failure's exit code before printing it
// (dashboard moved, unknown agent, unknown command), so the code survives.
function exitOnClosedStdout(error) {
  if (!error || error.code !== 'EPIPE') throw error;
  process.exit();
}

// Every stdout write of the CLI. Pipes take a raw fd write (console-write.js),
// which throws the EPIPE here instead of emitting it on process.stdout.
function writeStdout(text) {
  try {
    writeThrough(process.stdout, 1, text);
  } catch (error) {
    exitOnClosedStdout(error);
  }
}

// A stderr whose reader is gone (`2>&1 | head -1`, a closed log pipe) has no
// one left to read a diagnostic. Unlike stdout it is not the command's answer,
// so the message is dropped and the command finishes its work with its own
// exit code; ending the process here could cut a command off mid-write. If
// stdout went away too, its next write ends the process (exitOnClosedStdout).
// Any other error still throws.
function dropOnClosedStderr(error) {
  if (!error || error.code !== 'EPIPE') throw error;
}

function writeStderr(text) {
  try {
    writeThrough(process.stderr, 2, text);
  } catch (error) {
    dropOnClosedStderr(error);
  }
}

function createLogger() {
  return {
    log(value = '') {
      writeStdout(`${toText(value)}\n`);
    },
    error(value = '') {
      writeStderr(`${toText(value)}\n`);
    }
  };
}

function createSilentLogger() {
  return {
    log() {},
    error() {}
  };
}

function logHelpLine(t, logger, key) {
  logger.log(t('cli.help_item_line', { text: t(key) }));
}

function getCommandHelpUsage(command, t) {
  const suffix = String(command || '').replace(/[:\-]/g, '_');
  const key = `cli.help_${suffix}`;
  const usage = t(key);
  return usage === key ? null : usage;
}

function printQualityHelp(t, logger) {
  for (const key of ['cli.help_quality_audit', 'cli.help_quality_run', 'cli.help_quality_evals', 'cli.help_quality_bench']) logHelpLine(t, logger, key);
}

// The global --help, in print order; `null` is where the quality block goes.
const HELP_KEYS = [
  'cli.help_init', 'cli.help_install', 'cli.help_setup', 'cli.help_update',
  'cli.help_info', 'cli.help_doctor', 'cli.help_hygiene_scan', 'cli.help_evidence_prune',
  'cli.help_storage_triage', 'cli.help_i18n_add', 'cli.help_agents', 'cli.help_agent_prompt',
  'cli.help_agent_help', 'cli.help_agent_invoke', 'cli.help_agent_epilogue', 'cli.help_rule_new',
  'cli.help_doc_new', 'cli.help_decide', 'cli.help_observe', 'cli.help_observation_list',
  'cli.help_observation_resolve', 'cli.help_observation_route', 'cli.help_outcome_record', 'cli.help_outcome_report', 'cli.help_outcome_feedback', 'cli.help_outcome_share', 'cli.help_op_list', 'cli.help_op_show', 'cli.help_op_capture', 'cli.help_op_profile', 'cli.help_hooks_recap', 'cli.help_briefing_sources', 'cli.help_briefing_attach', 'cli.help_read_outline', 'cli.help_read_section', 'cli.help_read_find',
  'cli.help_briefing_approve', 'cli.help_briefing_unapprove', 'cli.help_briefing_review', 'cli.help_briefing_apply_feedback',
  'cli.help_briefing_feedback', 'cli.help_briefing_migrate_lineage', 'cli.help_exploration', 'cli.help_context_validate', 'cli.help_context_digest',
  'cli.help_context_pack', 'cli.help_context_search', 'cli.help_context_select', 'cli.help_context_brief',
  'cli.help_context_guard', 'cli.help_context_evals', 'cli.help_context_usage', 'cli.help_context_load',
  'cli.help_chain_audit', 'cli.help_chain_list', 'cli.help_chain_claim', 'cli.help_chain_resolve',
  'cli.help_chain_release', 'cli.help_chain_reconcile', 'cli.help_memory_status', 'cli.help_memory_summary',
  'cli.help_memory_search', 'cli.help_memory_archive', 'cli.help_memory_restore', 'cli.help_memory_trim', 'cli.help_brain_query',
  'cli.help_setup_context', 'cli.help_locale_apply', 'cli.help_locale_diff', 'cli.help_test_agents',
  'cli.help_test_smoke', 'cli.help_test_package', 'cli.help_workflow_plan', 'cli.help_workflow_next',
  'cli.help_workflow_status', 'cli.help_workflow_mode', 'cli.help_workflow_execute', 'cli.help_review_cycle',
  'cli.help_review_feature', 'cli.help_review_prepare', 'cli.help_review_check', 'cli.help_review_status',
  'cli.help_parallel_init', 'cli.help_parallel_doctor', 'cli.help_parallel_assign', 'cli.help_parallel_status',
  'cli.help_parallel_merge', 'cli.help_parallel_guard', 'cli.help_mcp_init', 'cli.help_mcp_doctor',
  'cli.help_qa_doctor', 'cli.help_qa_init', 'cli.help_qa_run', 'cli.help_qa_scan',
  'cli.help_browser_run', 'cli.help_browser_snapshot', 'cli.help_qa_report', 'cli.help_pentester_report',
  'cli.help_pentester_coverage', 'cli.help_pentester_ledger', 'cli.help_feature_list', 'cli.help_feature_register', 'cli.help_feature_tidy',
  'cli.help_feature_triage', 'cli.help_feature_current', 'cli.help_feature_trace', 'cli.help_qa_readers', 'cli.help_correction_lanes', 'cli.help_worktree_copies', 'cli.help_feature_diff',
  'cli.help_setup_detect', 'cli.help_genome_apply', 'cli.help_profiler_coverage', 'cli.help_feature_closure',
  'cli.help_feature_close', 'cli.help_feature_archive', 'cli.help_gate_check', 'cli.help_gate_approve',
  'cli.help_prototype_check', 'cli.help_ac_test_audit', 'cli.help_preflight', 'cli.help_pulse_update',
  'cli.help_agent_done', 'cli.help_commit_prepare', 'cli.help_commit_apply', 'cli.help_dossier_init', 'cli.help_dossier_show', 'cli.help_dossier_add_finding',
  'cli.help_detect_test_runner', 'cli.help_dev_resume_data', 'cli.help_dev_progress', 'cli.help_phase_next', 'cli.help_phase_run', 'cli.help_play_db', 'cli.help_session_kickoff', 'cli.help_plan',
  'cli.help_harness_init', 'cli.help_harness_validate', 'cli.help_harness_apply_validation', 'cli.help_harness_recovery', 'cli.help_harness_approve',
  'cli.help_harness_reject', 'cli.help_harness_status', 'cli.help_harness_check', 'cli.help_harness_retro',
  'cli.help_harness_preview', 'cli.help_verification_plan', 'cli.help_delegation_plan', 'cli.help_delegation_run',
  'cli.help_web_map', 'cli.help_web_scrape', 'cli.help_web_save', 'cli.help_web_extract',
  'cli.help_web_discover', 'cli.help_web_collect', 'cli.help_jev_judge', 'cli.help_jev_review',
  'cli.help_jev_agent_review', 'cli.help_scan_project', 'cli.help_config', 'cli.help_genome_doctor',
  'cli.help_genome_approve', 'cli.help_genome_migrate', 'cli.help_squad_status', 'cli.help_squad_doctor',
  'cli.help_squad_repair_genomes', 'cli.help_squad_validate', 'cli.help_squad_gateway', 'cli.help_squad_eval', 'cli.help_squad_preflight', 'cli.help_squad_runtime', 'cli.help_squad_usage',
  'cli.help_squad_pilot_approve', 'cli.help_squad_export', 'cli.help_squad_pipeline', 'cli.help_squad_plan', 'cli.help_squad_agent_create',
  'cli.help_squad_investigate', 'cli.help_squad_dashboard', 'cli.help_squad_worker', 'cli.help_squad_daemon',
  'cli.help_squad_mcp', 'cli.help_squad_roi', 'cli.help_squad_score', 'cli.help_squad_learning',
  'cli.help_agent_audit', null, 'cli.help_learning', 'cli.help_runtime_init',
  'cli.help_runtime_ingest', 'cli.help_runtime_task_start', 'cli.help_runtime_start', 'cli.help_runtime_update',
  'cli.help_runtime_task_finish', 'cli.help_runtime_finish', 'cli.help_runtime_task_fail', 'cli.help_runtime_fail',
  'cli.help_runtime_status', 'cli.help_runtime_log', 'cli.help_runtime_storage', 'cli.help_runtime_prune', 'cli.help_runtime_compact',
  'cli.help_agent_recover', 'cli.help_runtime_session_start', 'cli.help_runtime_session_log', 'cli.help_runtime_session_finish',
  'cli.help_runtime_session_status', 'cli.help_runtime_emit', 'cli.help_host_signature', 'cli.help_execution_offer',
  'cli.help_execution_seed', 'cli.help_execution_configure', 'cli.help_execution_profiles_validate', 'cli.help_execution_compile', 'cli.help_execution_run',
  'cli.help_execution_decide', 'cli.help_execution_status', 'cli.help_execution_dashboard', 'cli.help_execution_prices',
  'cli.help_execution_graph', 'cli.help_execution_dependencies', 'cli.help_live_start', 'cli.help_live_status',
  'cli.help_live_handoff', 'cli.help_live_close', 'cli.help_live_list', 'cli.help_scaffold_complete', 'cli.help_runtime_backup',
  'cli.help_runtime_restore', 'cli.help_skill_install', 'cli.help_skill_list', 'cli.help_skill_remove',
  'cli.help_skill_audit', 'cli.help_design_hybrid_options', 'cli.help_cloud_import_squad', 'cli.help_cloud_import_genome',
  'cli.help_cloud_publish_squad', 'cli.help_cloud_publish_genome', 'cli.help_auth_login', 'cli.help_auth_logout',
  'cli.help_auth_status', 'cli.help_workspace_init', 'cli.help_workspace_status', 'cli.help_workspace_open',
  'cli.help_genome_publish', 'cli.help_genome_install', 'cli.help_genome_list', 'cli.help_genome_remove',
  'cli.help_genome_install_store', 'cli.help_skill_publish', 'cli.help_squad_list', 'cli.help_squad_publish',
  'cli.help_squad_install', 'cli.help_squad_grant'
];

function printHelp(t, logger) {
  logger.log(t('cli.title_line', { title: t('cli.title') }));
  logger.log(t('cli.usage'));
  for (const key of HELP_KEYS) {
    if (key === null) printQualityHelp(t, logger);
    else logHelpLine(t, logger, key);
  }
}

function printAgentHelp(agentName, jsonMode, logger, t) {
  const { AGENT_DEFINITIONS } = require('./constants');
  const { getAgentDefinition } = require('./agents');

  if (!agentName) {
    const list = AGENT_DEFINITIONS.map((a) => ({
      id: a.id,
      displayName: a.displayName,
      description: a.description || ''
    }));
    if (jsonMode) {
      writeJson({ ok: true, agents: list });
      return;
    }
    logger.log(`${t('agents.help_available')}\n`);
    for (const a of list) {
      logger.log(`  @${a.id.padEnd(24)} ${a.description}`);
    }
    logger.log(`\n${t('agents.help_run_detail')}`);
    return;
  }

  // Single resolver: ids, renamed ids (`briefing-refiner`) and retired ids (`deyvin`).
  const agent = getAgentDefinition(agentName);

  if (!agent) {
    process.exitCode = 1;
    if (jsonMode) {
      writeJson({ ok: false, error: t('agents.help_unknown_agent', { agent: agentName }) });
    } else {
      logger.error(t('agents.help_unknown_agent', { agent: agentName }));
    }
    return;
  }

  if (jsonMode) {
    writeJson({
      ok: true,
      agent: {
        id: agent.id,
        displayName: agent.displayName,
        description: agent.description || '',
        command: agent.command,
        path: agent.path,
        aliases: agent.aliases || [],
        legacyIds: agent.legacyIds || [],
        flags: agent.flags || [],
        dependsOn: agent.dependsOn,
        output: agent.output
      }
    });
    return;
  }

  const aliasLine = agent.aliases && agent.aliases.length > 0
    ? ` (aliases: ${agent.aliases.join(', ')})`
    : '';
  const legacyLine = agent.legacyIds && agent.legacyIds.length > 0
    ? ` (formerly: ${agent.legacyIds.join(', ')})`
    : '';
  logger.log(`${agent.command} — ${agent.description || agent.displayName}${aliasLine}${legacyLine}\n`);
  logger.log(`${t('agents.help_usage')}`);
  logger.log(`  aioson agent:prompt ${agent.id} [path] [options]`);
  const claudeActivation = agent.id === 'help' ? '/aioson:agent:help' : `/${agent.id}`;
  logger.log(`  ${claudeActivation} [task description]                  ${t('agents.help_claude_code')}\n`);
  logger.log(t('agents.help_common_options'));
  logger.log(`  --tool=<tool>       ${t('agents.help_opt_tool')}`);
  logger.log(`  --language=<lang>   ${t('agents.help_opt_language')}`);
  logger.log(`  --headless          ${t('agents.help_opt_headless')}`);
  logger.log(`  --output=<path>     ${t('agents.help_opt_output')}`);
  logger.log(`  --json              ${t('agents.help_opt_json')}`);
  if (agent.flags && agent.flags.length > 0) {
    logger.log(`\n${t('agents.help_agent_options', { command: agent.command })}`);
    for (const flag of agent.flags) {
      logger.log(`  --${flag.name}=${flag.value.padEnd(Math.max(12 - flag.name.length, 1))} ${flag.description}`);
    }
  }
  if (agent.dependsOn.length > 0) {
    logger.log(`\n${t('agents.help_requires')}`);
    for (const dep of agent.dependsOn) {
      logger.log(`  ${dep}`);
    }
  }
  logger.log(`\n${t('agents.help_produces')}\n  ${agent.output}`);
  logger.log(`\n${t('agents.help_instruction_file')}\n  ${agent.path}`);
}

function commandSupportsJson(command) {
  return JSON_SUPPORTED_COMMANDS.has(command);
}

function writeJson(payload, { compact = false } = {}) {
  const text = `${compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)}\n`;
  writeStdout(text);
}

// Flags that carry an agent id. A renamed agent's legacy id (see `aliases`
// in constants.js) is canonicalized once here so every command downstream
// compares canonical ids; unknown/custom values pass through untouched.
const AGENT_ID_FLAGS = ['agent', 'from', 'to', 'source-agent', 'stage'];

function canonicalizeAgentFlags(options) {
  const { canonicalAgentId } = require('./agents');
  for (const flag of AGENT_ID_FLAGS) {
    const value = options[flag];
    if (typeof value !== 'string' || !value.trim()) continue;
    const canonical = canonicalAgentId(value);
    if (canonical !== value.trim().toLowerCase().replace(/^@/, '')) options[flag] = canonical;
  }
  return options;
}

// Every command whose dispatch is the plain call `run({ args, options, logger })`,
// one row per command with every name that reaches it (the colon form and its
// dash alias). A new command is one row here, not another branch in main().
// WITH_T marks the handlers that also take the translator `t`.
// main() looks a name up here before its own branches, so a name listed here
// must not also have a branch there: that branch would never run.
// A row calls its binding instead of storing it, because a lazy() binding is a
// stand-in that is only ever called (its identity and typeof say nothing about
// the module behind it). A Map, so a name like `constructor` finds no row.
const WITH_T = true;

function commandTable(rows) {
  const table = new Map();
  for (const [names, run, withT = false] of rows) {
    for (const name of names) table.set(name, { run, withT });
  }
  return table;
}

const COMMAND_TABLE = commandTable([
  [['init'], (input) => runInit(input), WITH_T],
  [['install'], (input) => runInstall(input), WITH_T],
  [['setup'], (input) => runSetup(input), WITH_T],
  [['update'], (input) => runUpdate(input), WITH_T],
  [['info'], (input) => runInfo(input), WITH_T],
  [['doctor'], (input) => runDoctorCommand(input), WITH_T],
  [['i18n:add', 'i18n-add'], (input) => runI18nAdd(input), WITH_T],
  [['agents'], (input) => runAgentsList(input), WITH_T],
  [['agent:prompt', 'agent-prompt', 'agent:invoke', 'agent-invoke'], (input) => runAgentPrompt(input), WITH_T],
  [['context:validate', 'context-validate'], (input) => runContextValidate(input), WITH_T],
  [['context:digest', 'context-digest'], (input) => runContextDigest(input)],
  [['context:pack', 'context-pack'], (input) => runContextPack(input), WITH_T],
  [['context:select', 'context-select'], (input) => runContextSelect(input), WITH_T],
  [['context:brief', 'context-brief'], (input) => runContextBrief(input), WITH_T],
  [['context:guard', 'context-guard'], (input) => runContextGuard(input), WITH_T],
  [['rules:lint', 'rules-lint'], (input) => runRulesLint(input), WITH_T],
  [['context:evals', 'context-evals'], (input) => runContextEvalsCommand(input), WITH_T],
  [['context:usage', 'context-usage'], (input) => runContextUsageCommand(input), WITH_T],
  [['rules:check', 'rules-check'], (input) => runRulesCheck(input), WITH_T],
  [['context:load', 'context-load'], (input) => runContextLoad(input), WITH_T],
  [['chain:audit', 'chain-audit'], (input) => runChainAudit(input), WITH_T],
  [['chain:list', 'chain-list'], (input) => runChainList(input), WITH_T],
  [['chain:claim', 'chain-claim'], (input) => runChainClaim(input), WITH_T],
  [['chain:resolve', 'chain-resolve'], (input) => runChainResolve(input), WITH_T],
  [['chain:release', 'chain-release'], (input) => runChainRelease(input), WITH_T],
  [['chain:reconcile', 'chain-reconcile'], (input) => runChainReconcile(input), WITH_T],
  [['setup:context', 'setup-context'], (input) => runSetupContext(input), WITH_T],
  [['locale:apply', 'locale-apply'], (input) => runLocaleApply(input), WITH_T],
  [['locale:diff', 'locale-diff'], (input) => runLocaleDiff(input), WITH_T],
  [['test:agents', 'test-agents'], (input) => runTestAgents(input), WITH_T],
  [['test:smoke', 'test-smoke'], (input) => runSmokeTest(input), WITH_T],
  [['test:package', 'test-package'], (input) => runPackageTest(input), WITH_T],
  [['workflow:plan', 'workflow-plan'], (input) => runWorkflowPlan(input), WITH_T],
  [['workflow:status', 'workflow-status'], (input) => runWorkflowStatus(input), WITH_T],
  [['workflow:heal', 'workflow-heal'], (input) => runWorkflowHeal(input), WITH_T],
  [['workflow:harden', 'workflow-harden'], (input) => runWorkflowHarden(input), WITH_T],
  [['parallel:init', 'parallel-init', 'orchestrator:init', 'orchestrator-init'], (input) => runParallelInit(input), WITH_T],
  [['parallel:doctor', 'parallel-doctor', 'orchestrator:doctor', 'orchestrator-doctor'], (input) => runParallelDoctor(input), WITH_T],
  [['parallel:assign', 'parallel-assign', 'orchestrator:assign', 'orchestrator-assign'], (input) => runParallelAssign(input), WITH_T],
  [['parallel:status', 'parallel-status', 'orchestrator:status', 'orchestrator-status'], (input) => runParallelStatus(input), WITH_T],
  [['parallel:merge', 'parallel-merge', 'orchestrator:merge', 'orchestrator-merge'], (input) => runParallelMerge(input), WITH_T],
  [['parallel:guard', 'parallel-guard', 'orchestrator:guard', 'orchestrator-guard'], (input) => runParallelGuard(input), WITH_T],
  [['mcp:init', 'mcp-init'], (input) => runMcpInit(input), WITH_T],
  [['mcp:doctor', 'mcp-doctor'], (input) => runMcpDoctor(input), WITH_T],
  [['qa:doctor', 'qa-doctor'], (input) => runQaDoctor(input), WITH_T],
  [['qa:init', 'qa-init'], (input) => runQaInit(input), WITH_T],
  [['qa:run', 'qa-run'], (input) => runQaRun(input), WITH_T],
  [['qa:scan', 'qa-scan'], (input) => runQaScan(input), WITH_T],
  [['browser:run', 'browser-run'], (input) => runBrowserRun(input), WITH_T],
  [['browser:snapshot', 'browser-snapshot'], (input) => runBrowserSnapshot(input), WITH_T],
  [['qa:report', 'qa-report'], (input) => runQaReport(input), WITH_T],
  [['pentester:report', 'pentester-report'], (input) => runPentesterReport(input), WITH_T],
  [['web:map', 'web-map'], (input) => runWebMap(input), WITH_T],
  [['web:scrape', 'web-scrape'], (input) => runWebScrape(input), WITH_T],
  [['web:save', 'web-save'], (input) => runWebSave(input), WITH_T],
  [['web:extract', 'web-extract'], (input) => runWebExtract(input), WITH_T],
  [['web:discover', 'web-discover'], (input) => runWebDiscover(input), WITH_T],
  [['web:collect', 'web-collect'], (input) => runWebCollect(input), WITH_T],
  [['jev:judge', 'jev-judge'], (input) => runJevJudge(input)],
  [['jev:review', 'jev-review'], (input) => runJevReview(input)],
  [['jev:agent-review', 'jev-agent-review'], (input) => runJevAgentReview(input)],
  [['scan:project', 'scan-project'], (input) => runScanProject(input), WITH_T],
  [['security:scan', 'security-scan'], (input) => runSecurityScan(input), WITH_T],
  [['security:audit', 'security-audit'], (input) => runSecurityAudit(input), WITH_T],
  [['audit:code', 'audit-code'], (input) => runAuditCode(input), WITH_T],
  [['rule:new', 'rule-new'], (input) => runRuleNew(input), WITH_T],
  [['doc:new', 'doc-new'], (input) => runDocNew(input), WITH_T],
  [['verify:artifact', 'verify-artifact'], (input) => runVerifyArtifact(input), WITH_T],
  [['delivery:parity', 'delivery-parity'], (input) => runDeliveryParity(input), WITH_T],
  [['design:seed', 'design-seed'], (input) => runDesignSeed(input), WITH_T],
  [['review:feature', 'review-feature'], (input) => runReviewFeature(input), WITH_T],
  [['config'], (input) => runConfig(input), WITH_T],
  [['genome:doctor', 'genome-doctor'], (input) => runGenomeDoctor(input), WITH_T],
  [['genome:approve', 'genome-approve'], (input) => runGenomeApprove(input)],
  [['genome:migrate', 'genome-migrate'], (input) => runGenomeMigrate(input), WITH_T],
  [['squad'], (input) => runSquadSession(input), WITH_T],
  [['squad:status', 'squad-status'], (input) => runSquadStatus(input), WITH_T],
  [['squad:doctor', 'squad-doctor'], (input) => runSquadDoctor(input), WITH_T],
  [['squad:repair-genomes', 'squad-repair-genomes'], (input) => runSquadRepairGenomes(input), WITH_T],
  [['squad:validate', 'squad-validate'], (input) => runSquadValidate(input), WITH_T],
  [['squad:gateway', 'squad-gateway'], (input) => runSquadGateway(input)],
  [['squad:eval', 'squad-eval'], (input) => runSquadEval(input), WITH_T],
  [['squad:pilot-approve', 'squad-pilot-approve'], (input) => runSquadPilotApprove(input)],
  [['squad:role-scan', 'squad-role-scan'], (input) => runSquadRoleScan(input)],
  [['squad:playbook', 'squad-playbook'], (input) => runSquadPlaybook(input)],
  [['squad:export', 'squad-export'], (input) => runSquadExport(input), WITH_T],
  [['squad:pipeline', 'squad-pipeline'], (input) => runSquadPipeline(input), WITH_T],
  [['squad:agent-create', 'squad-agent-create', 'squad:agent:create'], (input) => runSquadAgentCreate(input), WITH_T],
  [['squad:investigate', 'squad-investigate'], (input) => runSquadInvestigate(input), WITH_T],
  [['squad:dashboard', 'squad-dashboard'], (input) => runSquadDashboard(input), WITH_T],
  [['squad:processes', 'squad-processes'], (input) => runSquadProcesses(input), WITH_T],
  [['squad:worktrees', 'squad-worktrees'], (input) => runSquadWorktrees(input), WITH_T],
  [['squad:merge', 'squad-merge'], (input) => runSquadMerge(input), WITH_T],
  [['squad:recovery', 'squad-recovery'], (input) => runSquadRecovery(input), WITH_T],
  [['squad:deploy', 'squad-deploy'], (input) => runSquadDeploy(input), WITH_T],
  [['squad:plan', 'squad-plan'], (input) => runSquadPlan(input), WITH_T],
  [['squad:autorun', 'squad-autorun'], (input) => runSquadAutorun(input)],
  [['squad:dependency-graph', 'squad-dependency-graph'], (input) => runSquadDependencyGraph(input)],
  [['squad:tool:register', 'squad-tool-register'], (input) => runSquadToolRegister(input)],
  [['squad:review', 'squad-review'], (input) => runSquadReview(input)],
  [['agent:audit', 'agent-audit'], (input) => runAgentAudit(input)],
  [['skill:audit', 'skill-audit'], (input) => runSkillAudit(input)],
  [['brief:gen', 'brief-gen'], (input) => runBriefGen(input), WITH_T],
  [['harness:init', 'harness-init'], (input) => runHarnessInit(input), WITH_T],
  [['harness:validate', 'harness-validate'], (input) => runHarnessValidate(input), WITH_T],
  [['harness:apply-validation', 'harness-apply-validation'], (input) => runHarnessApplyValidation(input), WITH_T],
  [['harness:recovery', 'harness-recovery'], (input) => runHarnessRecovery(input)],
  [['harness:approve', 'harness-approve'], (input) => runHarnessApprove(input), WITH_T],
  [['harness:reject', 'harness-reject'], (input) => runHarnessReject(input), WITH_T],
  [['harness:status', 'harness-status'], (input) => runHarnessStatus(input), WITH_T],
  [['harness:check', 'harness-check'], (input) => runHarnessCheck(input), WITH_T],
  [['harness:retro', 'harness-retro'], (input) => runHarnessRetro(input), WITH_T],
  [['harness:retro-promote', 'harness-retro-promote'], (input) => runHarnessRetroPromote(input), WITH_T],
  [['harness:preview', 'harness-preview'], (input) => runHarnessPreview(input), WITH_T],
  [['verify:gate', 'verify-gate'], (input) => runVerifyGate(input), WITH_T],
  [['brief:validate', 'brief-validate'], (input) => runBriefValidate(input)],
  [['intake:ask', 'intake-ask'], (input) => runIntakeAsk(input)],
  [['preflight:context', 'preflight-context'], (input) => runPreflightContext(input)],
  [['context:compact', 'context-compact'], (input) => runContextCompact(input)],
  [['squad:scaffold', 'squad-scaffold'], (input) => runSquadScaffold(input)],
  [['squad:preflight', 'squad-preflight'], (input) => runSquadPreflight(input)],
  [['squad:runtime', 'squad-runtime'], (input) => runSquadRuntime(input)],
  [['squad:usage', 'squad-usage'], (input) => runSquadUsage(input)],
  [['pattern:detect', 'pattern-detect'], (input) => runPatternDetect(input)],
  [['self:loop', 'self-loop'], (input) => runSelfLoop(input)],
  [['squad:card', 'squad-card'], (input) => runSquadCard(input)],
  [['git:guard', 'git-guard'], (input) => runGitGuard(input)],
  [['commit:prepare', 'commit-prepare'], (input) => runCommitPrepare(input)],
  [['commit:apply', 'commit-apply'], (input) => runCommitApply(input)],
  [['agent:export-skill', 'agent-export-skill'], (input) => runAgentExportSkill(input)],
  [['learning:evolve', 'learning-evolve'], (input) => runLearningEvolve(input), WITH_T],
  [['learning:rollback', 'learning-rollback'], (input) => runLearningRollback(input)],
  [['learning:apply', 'learning-apply'], (input) => runLearningApply(input), WITH_T],
  [['learning:export', 'learning-export'], (input) => runLearningExport(input)],
  [['learning:auto-promote', 'learning-auto-promote'], (input) => runLearningAutoPromote(input)],
  [['spec:sync', 'spec-sync'], (input) => runSpecSync(input)],
  [['spec:status', 'spec-status'], (input) => runSpecStatus(input)],
  [['spec:checkpoint', 'spec-checkpoint'], (input) => runSpecCheckpoint(input)],
  [['spec:tasks', 'spec-tasks'], (input) => runSpecTasks(input)],
  [['runtime:init', 'runtime-init'], (input) => runRuntimeInit(input), WITH_T],
  [['runtime:ingest', 'runtime-ingest'], (input) => runRuntimeIngest(input), WITH_T],
  [['runtime:task:start', 'runtime-task-start'], (input) => runRuntimeTaskStart(input), WITH_T],
  [['runtime:start', 'runtime-start'], (input) => runRuntimeStart(input), WITH_T],
  [['runtime:update', 'runtime-update'], (input) => runRuntimeUpdate(input), WITH_T],
  [['runtime:task:finish', 'runtime-task-finish'], (input) => runRuntimeTaskFinish(input), WITH_T],
  [['runtime:finish', 'runtime-finish'], (input) => runRuntimeFinish(input), WITH_T],
  [['runtime:task:fail', 'runtime-task-fail'], (input) => runRuntimeTaskFail(input), WITH_T],
  [['runtime:fail', 'runtime-fail'], (input) => runRuntimeFail(input), WITH_T],
  [['runtime:status', 'runtime-status'], (input) => runRuntimeStatus(input), WITH_T],
  [['runtime:log', 'runtime-log'], (input) => runRuntimeLog(input), WITH_T],
  [['agent:done', 'agent-done'], (input) => runAgentDone(input), WITH_T],
  [['agent:recover', 'agent-recover'], (input) => runAgentRecover(input), WITH_T],
  [['runtime:session:start', 'runtime-session-start'], (input) => runRuntimeSessionStart(input), WITH_T],
  [['runtime:session:log', 'runtime-session-log'], (input) => runRuntimeSessionLog(input), WITH_T],
  [['runtime:session:finish', 'runtime-session-finish'], (input) => runRuntimeSessionFinish(input), WITH_T],
  [['runtime:session:status', 'runtime-session-status'], (input) => runRuntimeSessionStatus(input), WITH_T],
  [['runtime:emit', 'runtime-emit'], (input) => runRuntimeEmit(input), WITH_T],
  [['live:start', 'live-start'], (input) => runLiveStart(input), WITH_T],
  [['live:status', 'live-status'], (input) => runLiveStatus(input), WITH_T],
  [['live:handoff', 'live-handoff'], (input) => runLiveHandoff(input), WITH_T],
  [['live:close', 'live-close'], (input) => runLiveClose(input), WITH_T],
  [['live:list', 'live-list'], (input) => runLiveList(input), WITH_T],
  [['tool:capabilities', 'tool-capabilities'], (input) => runToolCapabilities(input), WITH_T],
  [['host:signature', 'host-signature'], (input) => runHostSignature(input), WITH_T],
  [['scaffold:complete', 'scaffold-complete'], (input) => runScaffoldComplete(input), WITH_T],
  [['deliver'], (input) => runDeliver(input), WITH_T],
  [['output-strategy:export', 'output-strategy-export'], (input) => runOutputStrategyExport(input), WITH_T],
  [['output-strategy:import', 'output-strategy-import'], (input) => runOutputStrategyImport(input), WITH_T],
  [['devlog:sync', 'devlog-sync'], (input) => runDevlogSync(input), WITH_T],
  [['hooks:emit', 'hooks-emit'], (input) => runHooksEmit(input)],
  [['hooks:recap', 'hooks-recap'], (input) => runHooksRecap(input)],
  [['hooks:install', 'hooks-install'], (input) => runHooksInstall(input), WITH_T],
  [['hooks:uninstall', 'hooks-uninstall'], (input) => runHooksUninstall(input)],
  [['session:guard', 'session-guard'], (input) => runSessionGuard(input)],
  [['devlog:process', 'devlog-process'], (input) => runDevlogProcess(input)],
  [['devlog:watch', 'devlog-watch'], (input) => runDevlogWatch(input)],
  [['devlog:export-brains', 'devlog-export-brains'], (input) => runDevlogExportBrains(input)],
  [['brain:query', 'brain-query'], (input) => runBrainQuery(input)],
  [['memory:status', 'memory-status'], (input) => runMemoryStatus(input)],
  [['memory:summary', 'memory-summary'], (input) => runMemorySummary(input)],
  [['memory:search', 'memory-search'], (input) => runMemorySearch(input), WITH_T],
  [['memory:archive', 'memory-archive'], (input) => runMemoryArchive(input), WITH_T],
  [['memory:restore', 'memory-restore'], (input) => runMemoryRestore(input), WITH_T],
  [['memory:trim', 'memory-trim'], (input) => runMemoryTrim(input), WITH_T],
  [['memory:reflect-prepare', 'memory-reflect-prepare'], (input) => runMemoryReflectPrepare(input)],
  [['memory:reflect-commit', 'memory-reflect-commit'], (input) => runMemoryReflectCommit(input)],
  [['scout:prep', 'scout-prep'], (input) => runScoutPrep(input)],
  [['scout:validate', 'scout-validate'], (input) => runScoutValidate(input)],
  [['scout:commit', 'scout-commit'], (input) => runScoutCommit(input)],
  [['notify'], (input) => runNotify(input)],
  [['runtime:storage', 'runtime-storage'], (input) => runRuntimeStorage(input), WITH_T],
  [['runtime:prune', 'runtime-prune'], (input) => runRuntimePrune(input), WITH_T],
  [['runtime:compact', 'runtime-compact'], (input) => runRuntimeCompact(input), WITH_T],
  [['runtime:backup', 'runtime-backup'], (input) => runRuntimeBackup(input), WITH_T],
  [['runtime:restore', 'runtime-restore'], (input) => runRuntimeRestore(input), WITH_T],
  [['backup:local', 'backup-local'], (input) => runBackupLocal(input), WITH_T],
  [['skill:install:store', 'skill-install-store'], (input) => runSkillInstallStore(input), WITH_T],
  [['skill:remove', 'skill-remove'], (input) => runSkillRemove(input), WITH_T],
  [['design-hybrid:options', 'design-hybrid-options'], (input) => runDesignHybridOptions(input), WITH_T],
  [['cloud:import:squad', 'cloud-import-squad'], (input) => runCloudImportSquad(input), WITH_T],
  [['cloud:import:genome', 'cloud-import-genome'], (input) => runCloudImportGenome(input), WITH_T],
  [['cloud:publish:squad', 'cloud-publish-squad'], (input) => runCloudPublishSquad(input), WITH_T],
  [['cloud:publish:genome', 'cloud-publish-genome'], (input) => runCloudPublishGenome(input), WITH_T],
  [['recovery:generate', 'recovery-generate'], (input) => runRecoveryGenerate(input), WITH_T],
  [['recovery:show', 'recovery-show'], (input) => runRecoveryShow(input), WITH_T],
  [['context:monitor', 'context-monitor'], (input) => runContextMonitor(input), WITH_T],
  [['context:health', 'context-health'], (input) => runContextHealth(input)],
  [['hygiene:scan', 'hygiene-scan'], (input) => runHygieneScan(input)],
  [['evidence:prune', 'evidence-prune'], (input) => runEvidencePrune(input)],
  [['storage:triage', 'storage-triage'], (input) => runStorageTriage(input)],
  [['context:trim', 'context-trim'], (input) => runContextTrim(input)],
  [['context:search', 'context-search'], (input) => runContextSearch(input), WITH_T],
  [['context:index', 'context-index', 'context:search:index', 'context-search-index'], (input) => runContextSearchIndex(input), WITH_T],
  [['context:cache', 'context-cache'], (input) => runContextCacheList(input), WITH_T],
  [['context:cache:save', 'context-cache-save'], (input) => runContextCacheSave(input), WITH_T],
  [['context:cache:restore', 'context-cache-restore'], (input) => runContextCacheRestore(input), WITH_T],
  [['context:cache:cleanup', 'context-cache-cleanup'], (input) => runContextCacheCleanup(input), WITH_T],
  [['sandbox:exec', 'sandbox-exec'], (input) => runSandboxExec(input), WITH_T],
  [['agent:load', 'agent-load'], (input) => runAgentLoad(input), WITH_T],
  [['agent:shard:index', 'agent-shard-index'], (input) => runAgentShardIndex(input), WITH_T],
  [['health'], (input) => runHealth(input), WITH_T],
  [['runner:run', 'runner-run'], (input) => runRunnerRun(input)],
  [['runner:plan', 'runner-plan'], (input) => runRunnerPlan(input)],
  [['preflight'], (input) => runPreflight(input)],
  [['classify'], (input) => runClassify(input)],
  [['verification:plan', 'verification-plan'], (input) => runVerificationPlan(input)],
  [['delegation:plan', 'delegation-plan'], (input) => runDelegationPlan(input)],
  [['delegation:run', 'delegation-run'], (input) => runDelegationRun(input)],
  [['prototype:check', 'prototype-check'], (input) => runPrototypeCheck(input)],
  [['verify:implementation', 'verify-implementation'], (input) => runVerifyImplementation(input)],
  [['sizing'], (input) => runSizing(input)],
  [['detect:test-runner', 'detect-test-runner'], (input) => runDetectTestRunner(input)],
  [['pulse:update', 'pulse-update'], (input) => runPulseUpdate(input)],
  [['agent:epilogue', 'agent-epilogue'], (input) => runAgentEpilogue(input), WITH_T],
  [['state:save', 'state-save', 'dev:state:write', 'dev-state-write'], (input) => runStateSave(input)],
  [['state:reset', 'state-reset'], (input) => runStateReset(input)],
  [['op:identity', 'op-identity'], (input) => runOpIdentity(input)],
  [['op:capture', 'op-capture'], (input) => runOpCapture(input)],
  [['observe'], (input) => runObserve(input)],
  [['observation:list', 'observation-list'], (input) => runObservationList(input)],
  [['observation:resolve', 'observation-resolve'], (input) => runObservationResolve(input)],
  [['observation:route', 'observation-route'], (input) => runObservationRoute(input)],
  [['outcome:record', 'outcome-record'], (input) => runOutcomeRecord(input)],
  [['outcome:report', 'outcome-report'], (input) => runOutcomeReport(input)],
  [['outcome:feedback', 'outcome-feedback'], (input) => runOutcomeFeedback(input)],
  [['outcome:share', 'outcome-share'], (input) => runOutcomeShare(input)],
  [['op:promote', 'op-promote'], (input) => runOpPromote(input)],
  [['op:forget', 'op-forget'], (input) => runOpForget(input)],
  [['op:list', 'op-list'], (input) => runOpList(input)],
  [['op:profile', 'op-profile'], (input) => runOpProfile(input)],
  [['op:show', 'op-show'], (input) => runOpShow(input)],
  [['op:reinforce', 'op-reinforce'], (input) => runOpReinforce(input)],
  [['op:migrate', 'op-migrate'], (input) => runOpMigrate(input)],
  [['feature:closure', 'feature-closure'], (input) => runFeatureClosure(input)],
  [['feature:close', 'feature-close'], (input) => runFeatureClose(input)],
  [['feature:sweep', 'feature-sweep'], (input) => runFeatureSweep(input)],
  [['feature:export', 'feature-export'], (input) => runFeatureExport(input)],
  [['feature:current', 'feature-current'], (input) => runFeatureCurrent(input)],
  [['feature:trace', 'feature-trace'], (input) => runFeatureTrace(input)],
  [['qa:readers', 'qa-readers'], (input) => runQaReaders(input)],
  [['correction:lanes', 'correction-lanes'], (input) => runCorrectionLanes(input)],
  [['worktree:copies', 'worktree-copies'], (input) => runWorktreeCopies(input)],
  [['feature:summary', 'feature-summary'], (input) => runFeatureSummary(input)],
  [['feature:acknowledge', 'feature-acknowledge'], (input) => runFeatureAcknowledge(input)],
  [['decision:add', 'decision-add'], (input) => runDecisionAdd(input)],
  [['decision:resolve', 'decision-resolve'], (input) => runDecisionResolve(input)],
  [['decision:list', 'decision-list'], (input) => runDecisionList(input)],
  [['decide'], (input) => runDecide(input)],
  [['feature:diff', 'feature-diff'], (input) => runFeatureDiff(input)],
  [['workflow:mode', 'workflow-mode'], (input) => runWorkflowMode(input)],
  [['genome:apply', 'genome-apply'], (input) => runGenomeApply(input)],
  [['setup:detect', 'setup-detect'], (input) => runSetupDetect(input)],
  [['pentester:coverage', 'pentester-coverage'], (input) => runPentesterCoverage(input), WITH_T],
  [['pentester:ledger', 'pentester-ledger'], (input) => runPentesterLedger(input)],
  [['profiler:coverage', 'profiler-coverage'], (input) => runProfilerCoverage(input)],
  [['feature:list', 'feature-list'], (input) => runFeatureList(input), WITH_T],
  [['feature:register', 'feature-register'], (input) => runFeatureRegister(input)],
  [['feature:tidy', 'feature-tidy'], (input) => runFeatureTidy(input)],
  [['feature:triage', 'feature-triage'], (input) => runFeatureTriage(input)],
  [['dossier:init', 'dossier-init'], (input) => runDossierInit(input)],
  [['dossier:show', 'dossier-show'], (input) => runDossierShow(input)],
  [['dossier:add-finding', 'dossier-add-finding'], (input) => runDossierAddFinding(input)],
  [['dossier:add-codemap', 'dossier-add-codemap'], (input) => runDossierAddCodemap(input)],
  [['dossier:link-rule', 'dossier-link-rule'], (input) => runDossierLinkRule(input)],
  [['dossier:add-research', 'dossier-add-research'], (input) => runDossierAddResearch(input)],
  [['dossier:audit', 'dossier-audit'], (input) => runDossierAudit(input)],
  [['dossier:compact', 'dossier-compact'], (input) => runDossierCompact(input)],
  [['dev:resume-data', 'dev-resume-data'], (input) => runDevResumeData(input)],
  [['dev:progress', 'dev-progress'], (input) => runDevProgress(input)],
  [['session:kickoff', 'session-kickoff'], (input) => runSessionKickoff(input)],
  [['phase:next', 'phase-next'], (input) => runPhaseNext(input)],
  [['phase:run', 'phase-run'], (input) => runPhaseRun(input)],
  [['play:db', 'play-db'], (input) => runPlayDb(input), WITH_T],
  [['revision:open', 'revision-open'], (input) => runRevisionOpen(input)],
  [['revision:list', 'revision-list'], (input) => runRevisionList(input)],
  [['revision:resolve', 'revision-resolve'], (input) => runRevisionResolve(input)],
  [['ac:test-audit', 'ac-test-audit'], (input) => runAcTestAudit(input)],
  [['sdd:benchmark', 'sdd-benchmark'], (input) => runSddBenchmark(input)],
  [['benchmark:bootstrap', 'benchmark-bootstrap'], (input) => runBenchmarkBootstrap(input)],
  [['gate:check', 'gate-check'], (input) => runGateCheck(input)],
  [['gate:approve', 'gate-approve'], (input) => runGateApprove(input)],
  [['artifact:validate', 'artifact-validate'], (input) => runArtifactValidate(input)],
  [['spec:analyze', 'spec-analyze'], (input) => runSpecAnalyze(input)],
  [['forge:compile', 'forge-compile'], (input) => runForgeCompile(input)],
  [['workflow:execute', 'workflow-execute'], (input) => runWorkflowExecute(input)],
  [['runner:queue:from-plan', 'runner-queue-from-plan'], (input) => runRunnerQueueFromPlan(input)],
  [['auth:login', 'auth-login'], (input) => runAuthLogin(input), WITH_T],
  [['auth:logout', 'auth-logout'], (input) => runAuthLogout(input), WITH_T],
  [['auth:status', 'auth-status'], (input) => runAuthStatus(input), WITH_T],
  [['workspace:init', 'workspace-init'], (input) => runWorkspaceInit(input), WITH_T],
  [['workspace:status', 'workspace-status'], (input) => runWorkspaceStatus(input), WITH_T],
  [['workspace:open', 'workspace-open'], (input) => runWorkspaceOpen(input), WITH_T],
  [['genome:publish', 'genome-publish'], (input) => runGenomePublish(input), WITH_T],
  [['genome:install', 'genome-install'], (input) => runGenomeInstall(input), WITH_T],
  [['genome:install:store', 'genome-install-store'], (input) => runGenomeInstallStore(input), WITH_T],
  [['genome:list', 'genome-list'], (input) => runGenomeList(input), WITH_T],
  [['genome:remove', 'genome-remove'], (input) => runGenomeRemove(input), WITH_T],
  [['compress:agents', 'compress-agents'], (input) => runCompressAgents(input)],
  [['skill:publish', 'skill-publish'], (input) => runSkillPublish(input), WITH_T],
  [['squad:list', 'squad-list'], (input) => runSquadList(input), WITH_T],
  [['squad:publish', 'squad-publish'], (input) => runSquadPublish(input), WITH_T],
  [['squad:install', 'squad-install'], (input) => runSquadInstall(input), WITH_T],
  [['squad:grant', 'squad-grant'], (input) => runSquadGrant(input), WITH_T],
  [['system:package', 'system-package'], (input) => runSystemPackage(input), WITH_T],
  [['system:publish', 'system-publish'], (input) => runSystemPublish(input), WITH_T],
  [['system:list', 'system-list'], (input) => runSystemList(input), WITH_T],
  [['system:install', 'system-install'], (input) => runSystemInstall(input), WITH_T],
  [['briefing:sources', 'briefing-sources'], (input) => runBriefingSources(input), WITH_T],
  [['briefing:attach', 'briefing-attach'], (input) => runBriefingAttach(input), WITH_T],
  [['read:outline', 'read-outline'], (input) => runReadOutline(input)],
  [['read:section', 'read-section'], (input) => runReadSection(input)],
  [['read:find', 'read-find'], (input) => runReadFind(input)],
  [['briefing:approve', 'briefing-approve'], (input) => runBriefingApprove(input)],
  [['briefing:unapprove', 'briefing-unapprove'], (input) => runBriefingUnapprove(input)],
  [['briefing:review', 'briefing-review'], (input) => runBriefingReview(input)],
  [['briefing:apply-feedback', 'briefing-apply-feedback'], (input) => runBriefingApplyFeedback(input)],
  [['briefing:feedback', 'briefing-feedback'], (input) => runBriefingFeedback(input)],
  [['briefing:migrate-lineage', 'briefing-migrate-lineage'], (input) => runBriefingMigrateLineage(input), WITH_T],
  [['exploration:init', 'exploration-init'], (input) => runExplorationInit(input)],
  [['exploration:configure', 'exploration-configure'], (input) => runExplorationConfigure(input)],
  [['exploration:references', 'exploration-references'], (input) => runExplorationReferences(input)],
  [['exploration:intake', 'exploration-intake'], (input) => runExplorationIntake(input)],
  [['exploration:scan', 'exploration-scan'], (input) => runExplorationScan(input)],
  [['exploration:add-run', 'exploration-add-run'], (input) => runExplorationAddRun(input)],
  [['exploration:record', 'exploration-record'], (input) => runExplorationRecord(input)],
  [['exploration:validate', 'exploration-validate'], (input) => runExplorationValidate(input)],
  [['exploration:status', 'exploration-status'], (input) => runExplorationStatus(input)],
  [['exploration:review', 'exploration-review'], (input) => runExplorationReview(input)],
  [['exploration:select', 'exploration-select'], (input) => runExplorationSelect(input)],
  [['exploration:promote', 'exploration-promote'], (input) => runExplorationPromote(input)],
  [['exploration:run', 'exploration-run'], (input) => runExplorationRun(input)]
]);

// Calls answered before any command runs; true when this one was.
// - A folder that is a shell variable no shell expanded ("$PWD" under cmd) is
//   never a project: a hook ends silently, and the old agy lines that made the
//   call are retired; any other command is refused (src/lib/unexpanded-target.js).
// - A removed dashboard command says where the dashboard went.
async function answeredBeforeDispatch(command, args, { t, jsonMode, logger }) {
  const refuse = (code, message, extra) => {
    process.exitCode = 1;
    if (jsonMode) writeJson({ ok: false, error: { code, message, ...extra } });
    else logger.error(code === 'dashboard_moved' ? t('cli.dashboard_moved_line', { message }) : message);
    return true;
  };
  const unusable = await require('./lib/unexpanded-target').settleUnusableTarget(command, args);
  if (unusable) {
    return unusable.refused
      ? refuse('unexpanded_target', t('cli.unexpanded_target', { value: unusable.refused }), { value: unusable.refused })
      : true;
  }
  if (LEGACY_DASHBOARD_COMMANDS.has(command)) return refuse('dashboard_moved', t('cli.dashboard_moved', { command }), { command });
  return false;
}

async function main() {
  const parsed = parseArgv(process.argv);
  // `aioson auth login` — the spoken form a sentence suggests — is `auth:login`.
  if (parsed.command === 'auth' && ['login', 'logout', 'status'].includes(parsed.args[0])) parsed.command = `auth:${parsed.args.shift()}`;
  const { command, args, options } = parsed;
  canonicalizeAgentFlags(options);
  const locale = normalizeLocale(options.locale || process.env.AIOS_LITE_LOCALE || 'en');
  const jsonMode = Boolean(options.json);
  const { t } = createTranslator(locale);
  const logger = createLogger();
  const silentLogger = createSilentLogger();

  // Deprecated command families — implemented but ownerless (no agent or doc
  // routes to them; pente-fino audit 2026-08-12, owner decision: deprecate
  // without removing). Warn, never block; removal waits for a major release.
  // Live look-alikes stay untouched: runtime:emit, agent:execution:dispatch,
  // devlog:process, detect:test-runner.
  const DEPRECATED_COMMAND_PREFIXES = [
    'parallel:', 'parallel-',
    'orchestrator:', 'orchestrator-',
    'runner:', 'runner-',
    'cloud:', 'cloud-',
    'learning:', 'learning-',
    'context:cache', 'context-cache',
    'recovery:', 'recovery-',
    'pattern:detect', 'pattern-detect',
    'output-strategy:'
  ];
  if (command && DEPRECATED_COMMAND_PREFIXES.some((p) => command.startsWith(p))) {
    // `--json` promises a machine-only envelope — no human logs on either
    // stream — so the notice is for interactive runs only.
    if (!jsonMode) {
      const warn = typeof logger.warn === 'function' ? logger.warn.bind(logger) : logger.log.bind(logger);
      warn(`[deprecated] "${command}" belongs to an ownerless command family scheduled for removal in a future major release.`);
    }
  }

  if (
    command === '--version' ||
    command === '-v' ||
    command === 'version' ||
    options.version === true
  ) {
    const { getCliVersionSync, getGitBuildInfoSync, getCliVersionLabelSync } = require('./version');
    const version = getCliVersionSync();
    const git = getGitBuildInfoSync();
    if (jsonMode) {
      writeJson({ ok: true, version, git_sha: git ? git.sha : null, git_date: git ? git.date : null });
    } else {
      logger.log(`aioson ${getCliVersionLabelSync()}`);
    }
    return;
  }

  if (options.help && AGENT_HELP_COMMANDS.has(command)) {
    printAgentHelp(args[0], jsonMode, logger, t);
    return;
  }
  if (command === 'agent:help' || command === 'agent-help') {
    printAgentHelp(args[0], jsonMode, logger, t);
    return;
  }

  if (
    command === 'help' ||
    command === '--help' ||
    command === '-h'
  ) {
    printHelp(t, logger);
    return;
  }

  if (options.help && !DEDICATED_HELP_COMMANDS.has(command)) {
    const usage = getCommandHelpUsage(command, t);
    if (usage) {
      if (jsonMode) writeJson({ ok: true, command, usage });
      else logger.log(usage);
    } else {
      printHelp(t, logger);
    }
    return;
  }

  if (await answeredBeforeDispatch(command, args, { t, jsonMode, logger })) return;

  try {
    let result = null;
    const commandLogger =
      jsonMode && commandSupportsJson(command) ? silentLogger : logger;

    // Inside a live session — or a host chat that names itself to its
    // commands (src/lib/chat-session.js) — a workflow command that names a
    // feature says which feature THAT session is on (src/lib/session-feature.js)
    // before it runs, so `feature:current` keeps answering it there, whatever
    // another chat of the same folder registers or advances. The cheap test
    // first: hooks call this entry on every tool use and name no feature.
    if ((typeof options.feature === 'string' || typeof options['expect-feature'] === 'string')
      && (process.env.AIOSON_LIVE_SESSION_KEY || process.env.AIOSON_LIVE_SESSION
        || require('./lib/chat-session').resolveChatIdentity(process.env))) {
      try {
        await require('./lib/session-feature').bindSessionFeatureForCommand({ command, args, options });
      } catch { /* never fails the command */ }
    }

    // Plain commands come from COMMAND_TABLE. The branches below pick a handler
    // or shape its options (a sub-command, a name prefix, a flag); read top to
    // bottom, a prefix branch answers for every later name it covers.
    const standard = COMMAND_TABLE.get(command);
    if (standard) {
      const input = { args, options, logger: commandLogger };
      result = await standard.run(standard.withT ? { ...input, t } : input);
    } else if (
      command === 'workflow:next' ||
      command === 'workflow-next' ||
      command === 'agent:next' ||
      command === 'agent-next'
    ) {
      if (options.status || options.suggest) {
        result = await runWorkflowStatus({ args, options, logger: commandLogger, t });
      } else {
        result = await runWorkflowNext({ args, options, logger: commandLogger, t });
      }
    } else if (command === 'review:prepare' || command === 'review-prepare') {
      result = await runReviewPrepare({ args, options, logger: commandLogger });
      if (!jsonMode) process.exitCode = result.exitCode;
    } else if (command === 'review:check' || command === 'review-check') {
      result = await runReviewCheck({ args, options, logger: commandLogger });
      if (!jsonMode) process.exitCode = result.exitCode;
    } else if (command === 'review:status' || command === 'review-status') {
      result = await runReviewStatus({ args, options, logger: commandLogger });
      if (!jsonMode) process.exitCode = result.exitCode;
    } else if (command === 'squad:worker' || command === 'squad-worker') {
      const sub = options.sub || 'list';
      result = await runSquadWorker({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else if (command === 'squad:daemon' || command === 'squad-daemon') {
      const sub = options.sub || 'status';
      result = await runSquadDaemon({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else if (command === 'squad:mcp:call' || command === 'squad-mcp-call') {
      result = await runSquadMcp({ args, options: { ...options, sub: 'call' }, logger: commandLogger, t });
    } else if (command === 'squad:mcp' || command === 'squad-mcp') {
      const sub = options.sub || 'status';
      result = await runSquadMcp({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else if (command === 'squad:roi' || command === 'squad-roi') {
      const sub = options.sub || 'report';
      result = await runSquadRoi({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else if (command === 'squad:score' || command === 'squad-score') {
      result = await runSquadScore({ args, options, logger: commandLogger, translator: t });
    } else if (command === 'squad:webhook' || command === 'squad-webhook') {
      const sub = options.sub || 'start';
      result = await runSquadWebhook({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else if (command === 'squad:bus' || command === 'squad-bus') {
      const sub = args[1] || options.sub || 'read';
      result = await runSquadBus({ args, options: { ...options, sub }, logger: commandLogger });
    } else if (isQualityCommand(command)) {
      result = await runQualityCommand(command, { args, options, logger: commandLogger });
    } else if (command === 'squad:learning' || command === 'squad-learning') {
      const sub = args[1] || 'list';
      result = await runSquadLearning({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else if (command.startsWith('learning:') || command === 'learning') {
      const sub = command === 'learning' ? (options.sub || args[1] || 'list') : command.split(':')[1];
      result = await runLearning({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else if (command === 'plan:bind' || command === 'plan-bind') {
      result = await runImplementationPlan({ args, options: { ...options, sub: 'bind' }, logger: commandLogger, t });
    } else if (command.startsWith('plan:') || command === 'plan') {
      const sub = command === 'plan' ? (args[1] || 'show') : command.split(':')[1];
      result = await runImplementationPlan({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else if (command === 'skill:install' || command === 'skill-install') {
      if (options.from === 'store') {
        result = await runSkillInstallStore({ args, options, logger: commandLogger, t });
      } else {
        result = await runSkillInstall({ args, options, logger: commandLogger, t });
      }
    } else if (command === 'skill:list' || command === 'skill-list') {
      if (options.remote) {
        result = await runSkillListRemote({ args, options, logger: commandLogger, t });
      } else {
        result = await runSkillList({ args, options, logger: commandLogger, t });
      }
    } else if (command.startsWith('tool:') || command.startsWith('tool-')) {
      const sub = command.replace(/^tool[:-]/, '');
      result = await runToolRegistry({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else if (command === 'runner:queue' || command === 'runner-queue') {
      const sub = args[1] || options.sub || 'list';
      result = await runRunnerQueue({ args, options: { ...options, sub }, logger: commandLogger });
    } else if (command === 'runner:daemon' || command === 'runner-daemon') {
      const sub = args[1] || options.sub || 'status';
      result = await runRunnerDaemon({ args, options: { ...options, sub }, logger: commandLogger });
    } else if (command.startsWith('agent:execution:') || command.startsWith('agent-execution-')) {
      const sub = command.replace(/^agent:execution:|^agent-execution-/, '');
      result = await runAgentExecution({ args, options: { ...options, sub }, logger: commandLogger });
    } else if (command.startsWith('execution:') || command.startsWith('execution-')) {
      const sub = command.replace(/^execution:|^execution-/, '');
      result = await runExecution({ args, options: { ...options, sub }, logger: commandLogger });
    } else if (command === 'feature:archive' || command === 'feature-archive') {
      if (options.sweep) {
        result = await runFeatureSweep({ args, options, logger: commandLogger });
      } else {
        result = await runFeatureArchive({ args, options, logger: commandLogger });
      }
    } else if (command.startsWith('review-cycle:') || command.startsWith('review-cycle-')) {
      const sub = command.replace(/^review-cycle[:-]/, '');
      result = await runReviewCycle({ args, options: { ...options, sub }, logger: commandLogger, t });
    } else {
      const message = t('cli.unknown_command', { command });
      process.exitCode = 1;
      if (jsonMode) {
        writeJson({
          ok: false,
          error: {
            code: 'unknown_command',
            message,
            command
          }
        });
      } else {
        logger.error(t('cli.unknown_command_line', { message }));
        printHelp(t, logger);
      }
      return;
    }

    // A failed command must fail the process in both human and JSON modes
    // (`workflow:heal` once exited 0), and before the JSON is written: a
    // reader that closes stdout early ends the process with this code.
    if (result && typeof result.exitCode === 'number') {
      process.exitCode = result.exitCode;
    } else if (result && Object.prototype.hasOwnProperty.call(result, 'ok') && !result.ok) {
      process.exitCode = 1;
    }

    if (jsonMode && commandSupportsJson(command)) {
      // The session-start reads (`context:digest`, `op:list --titles-only`) are paid on every session: compact.
      const compact = ((command === 'op:list' || command === 'op-list') && Boolean(options['titles-only']))
        || command === 'context:digest' || command === 'context-digest';
      writeJson(result || { ok: true }, { compact });
    }
  } catch (error) {
    process.exitCode = 1;
    if (jsonMode) {
      writeJson({
        ok: false,
        error: {
          code: error.runtimeDiagnostic?.code ?? error.jsonCode ?? 'command_error',
          message: error.runtimeDiagnostic ? 'Runtime preparation failed. Review the listed files.' : error.message,
          ...(error.runtimeDiagnostic ? { files: error.runtimeDiagnostic.files } : {}),
          // A refusal a host acts on (e.g. update's downgrade guard) carries
          // its facts as fields, so the host never parses localized prose.
          ...(error.jsonDetails ? { details: error.jsonDetails } : {}),
          command
        }
      });
    } else {
      logger.error(t('cli.error_prefix', { message: error.message }));
    }
  }
}

// Commands that write to the process.stdout stream directly get the EPIPE as
// an 'error' event; without a listener it crashed with "Unhandled 'error' event".
process.stdout.on('error', exitOnClosedStdout);
// The same for stderr: without a listener a closed stderr crashed the command.
process.stderr.on('error', dropOnClosedStderr);
main();
