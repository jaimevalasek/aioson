'use strict';

// What aioson and its agents rewrite by themselves never sits beside the
// owner's work in git: a new project ignores it, a project that already
// versioned it gets it out by one command, and nothing leaves the disk.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { ensureProjectGitignorePolicy, listManagedTrackedIgnoredPaths } = require('../src/installer');
const {
  GENERATED_IGNORE_RULES,
  generatedGroupOf,
  listVersionedGenerated,
  stopVersioning,
  versionedGeneratedParams
} = require('../src/lib/generated-files');
const { runCommitPrepare } = require('../src/commands/commit-prepare');
const { runStorageTriage } = require('../src/commands/storage-triage');
const { runHygieneScan } = require('../src/commands/hygiene-scan');
const { runFeatureArchive } = require('../src/commands/feature-archive');

const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 50 };
const SILENT = { log() {}, error() {}, warn() {} };

// One path per rule, written by the producer the catalog names.
const GENERATED = [
  '.aioson/context/audit-code.json',
  '.aioson/context/rules-check.json',
  '.aioson/context/verify-artifact-visual.json',
  '.aioson/context/spec-analyze-orders.json',
  '.aioson/plans/orders/last-check-output.json',
  '.aioson/context/workflow.events.jsonl',
  '.aioson/context/workflow.errors.jsonl',
  '.aioson/context/last-handoff.json',
  '.aioson/context/handoff-protocol.json',
  '.aioson/context/browser/smoke.json',
  '.aioson/context/features/orders/browser/tour.json',
  '.aioson/context/features/orders/browser/tour.md',
  '.aioson/briefings/orders/browser/proto.json',
  '.aioson/context/execution-checkpoints/orders/run/tests.log',
  '.aioson/context/execution-checkpoints/orders/run/tests.exitcode',
  '.aioson/context/done/old/dossier/qa-evidence/unit.exit-code',
  '.aioson/tmp/chrome-profile/Default/Cookies',
  '.aioson/preview.json',
  '.aioson/qa/walkthroughs/orders/out/list.png',
  '.aioson/qa/walkthroughs/orders/demo.webm'
];
// The memory another checkout resumes from, and evidence a person reads.
const KEPT = [
  '.aioson/context/features.md',
  '.aioson/context/dev-state.md',
  '.aioson/context/project-pulse.md',
  '.aioson/context/workflow.state.json',
  '.aioson/context/observations.json',
  '.aioson/context/qa-report-orders.md',
  '.aioson/context/features/orders/dossier.md',
  '.aioson/context/features/orders/visual-evidence.json',
  '.aioson/context/features/browser/prd.md',
  '.aioson/context/done/orders/spec-analyze-orders.json',
  '.aioson/context/done/orders/dossier/browser/tour.json',
  '.aioson/context/done/orders/briefings/browser/proto.json',
  '.aioson/qa/walkthroughs/orders/tour.json',
  '.aioson/plans/orders/harness-contract.json',
  '.aioson/agents/dev.md'
];

let scratch;
let previousBackups;

test.beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-generated-'));
  previousBackups = process.env.AIOSON_BACKUPS_DIR;
  process.env.AIOSON_BACKUPS_DIR = path.join(scratch, 'home-backups');
});

test.afterEach(() => {
  if (previousBackups === undefined) delete process.env.AIOSON_BACKUPS_DIR;
  else process.env.AIOSON_BACKUPS_DIR = previousBackups;
  process.exitCode = 0;
  fs.rmSync(scratch, RM);
});

function write(dir, rel, content = `${rel}\n`) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function git(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function lines(output) {
  return output.split('\n').map((line) => line.trim()).filter(Boolean).sort();
}

/** A repository that committed everything before the policy knew these files. */
async function legacyRepo(sub = '') {
  const root = path.join(scratch, 'repo');
  const dir = path.join(root, sub);
  fs.mkdirSync(dir, { recursive: true });
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test User');
  git(root, 'config', 'core.autocrlf', 'false');
  write(dir, '.aioson/context/project.context.md', '---\nproject_name: legacy\n---\n');
  for (const rel of [...GENERATED, ...KEPT, 'src/app.js']) write(dir, rel);
  git(root, 'add', '-f', '-A');
  git(root, 'commit', '-q', '-m', 'legacy');
  await ensureProjectGitignorePolicy(dir);
  git(root, 'add', '--', path.join(dir, '.aioson', '.gitignore'));
  git(root, 'commit', '-q', '-m', 'policy');
  return dir;
}

test('the policy ignores every generated file and none of the project memory, in git itself', async () => {
  const dir = path.join(scratch, 'fresh');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q');
  await ensureProjectGitignorePolicy(dir);
  const ignored = (rel) => spawnSync('git', ['check-ignore', '-q', rel], { cwd: dir }).status === 0;
  for (const rel of GENERATED) {
    assert.equal(ignored(rel), true, `git ignores ${rel}`);
    assert.ok(generatedGroupOf(rel), `the catalog names ${rel}`);
  }
  for (const rel of KEPT) {
    assert.equal(ignored(rel), false, `git keeps ${rel}`);
    assert.equal(generatedGroupOf(rel), null, `the catalog leaves ${rel} alone`);
  }
  for (const rule of GENERATED_IGNORE_RULES) assert.ok(rule.startsWith('.aioson/'), `${rule} stays inside .aioson/`);
});

test('storage:triage --apply takes generated files out of git and leaves every byte on disk', async () => {
  const dir = await legacyRepo();
  const versioned = listVersionedGenerated(dir).map((item) => item.path).sort();
  const captures = GENERATED.filter((rel) => rel.startsWith('.aioson/qa/'));
  assert.deepEqual(versioned, GENERATED.filter((rel) => !captures.includes(rel)).sort(), 'captures a project committed stay its decision');
  assert.deepEqual(versionedGeneratedParams(dir), { count: versioned.length });
  assert.deepEqual(listManagedTrackedIgnoredPaths(dir).filter((rel) => !captures.includes(rel)), [], 'they are never named in the manual git rm remedy');

  const report = await runStorageTriage({ args: [dir], options: { json: true } });
  const finding = report.findings.find((item) => item.kind === 'versioned_generated');
  assert.equal(finding.decides, 'auto');
  assert.equal(finding.count, versioned.length);
  assert.equal(finding.groups.reduce((total, group) => total + group.count, 0), versioned.length);
  assert.equal(git(dir, 'diff', '--cached', '--name-only'), '', 'a report changes nothing');

  // A report rewritten after a `git add` no longer matches its index entry.
  write(dir, '.aioson/context/audit-code.json', 'staged\n');
  git(dir, 'add', '-u', '--', '.aioson/context/audit-code.json');
  write(dir, '.aioson/context/audit-code.json', 'rewritten since\n');

  const applied = await runStorageTriage({ args: [dir], options: { json: true, apply: true } });
  assert.equal(applied.ok, true, JSON.stringify(applied.steps));
  assert.deepEqual(lines(git(dir, 'diff', '--cached', '--name-only', '--diff-filter=D')), versioned);
  assert.deepEqual(lines(git(dir, 'diff', '--cached', '--name-only', '--diff-filter=ACMR')), []);
  for (const rel of GENERATED) assert.ok(fs.existsSync(path.join(dir, rel)), `${rel} is still on disk`);
  assert.equal(fs.readFileSync(path.join(dir, '.aioson/context/audit-code.json'), 'utf8'), 'rewritten since\n');
  git(dir, 'commit', '-q', '-m', 'chore');

  for (const rel of versioned) write(dir, rel, 'the next session\n');
  assert.equal(git(dir, 'status', '--porcelain'), '', 'the next session leaves the tree clean');
  assert.equal(versionedGeneratedParams(dir), null);
});

test('a project that re-includes a generated file on purpose keeps it versioned', async () => {
  const dir = await legacyRepo();
  fs.appendFileSync(path.join(dir, '.aioson', '.gitignore'), '!/context/audit-code.json\n');
  assert.equal(listVersionedGenerated(dir).some((item) => item.path === '.aioson/context/audit-code.json'), false);
  assert.equal(await ensureProjectGitignorePolicy(dir), 0, 'an update writes nothing after the project line, so the line still wins');
  assert.equal(spawnSync('git', ['check-ignore', '-q', '--no-index', '.aioson/context/audit-code.json'], { cwd: dir }).status, 1);
});

test('commit:prepare never commits a new version of a generated file: naming one takes it out of git', async () => {
  const dir = await legacyRepo();
  for (const rel of ['src/app.js', '.aioson/context/audit-code.json', '.aioson/context/execution-checkpoints/orders/run/tests.log']) write(dir, rel, 'v2\n');
  const result = await runCommitPrepare({
    args: [dir, 'src/', '.aioson/context/audit-code.json', '.aioson/context/execution-checkpoints/'],
    options: { json: true, 'agent-safe': true, mode: 'headless' },
    logger: SILENT
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([...result.untrackedGenerated].sort(), ['.aioson/context/audit-code.json', '.aioson/context/execution-checkpoints/orders/run/tests.log']);
  assert.deepEqual(result.excludedByGuard, [], 'a versioned log leaves git instead of being refused');
  assert.deepEqual(result.trackedIgnored, []);
  assert.deepEqual(lines(git(dir, 'diff', '--cached', '--name-status')), [
    'D\t.aioson/context/audit-code.json',
    'D\t.aioson/context/execution-checkpoints/orders/run/tests.log',
    'M\tsrc/app.js'
  ]);
  assert.ok(result.generatedVersioned > 0, 'the rest is reported for a commit of its own');
  const prep = JSON.parse(fs.readFileSync(result.prepPath, 'utf8'));
  assert.match(prep.diff, /deleted file mode/);
  assert.doesNotMatch(prep.diff, /^-\.aioson\/context\/audit-code\.json$/m, 'the former lines of a deleted report are not in the prep');
});

test('commit:prepare --staged-only: a new version somebody already staged leaves git too', async () => {
  const dir = await legacyRepo();
  write(dir, 'src/app.js', 'v2\n');
  write(dir, '.aioson/context/rules-check.json', 'v2\n');
  git(dir, 'add', '-u', '--', 'src/app.js', '.aioson/context/rules-check.json');
  const result = await runCommitPrepare({
    args: [dir],
    options: { json: true, 'agent-safe': true, 'staged-only': true, mode: 'headless' },
    logger: SILENT
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.untrackedGenerated, ['.aioson/context/rules-check.json']);
  assert.deepEqual(lines(git(dir, 'diff', '--cached', '--name-status')), ['D\t.aioson/context/rules-check.json', 'M\tsrc/app.js']);
  assert.equal(fs.readFileSync(path.join(dir, '.aioson/context/rules-check.json'), 'utf8'), 'v2\n');
});

test('commit:prepare --untrack-generated prepares that commit alone, also from a project in a subfolder', async () => {
  const dir = await legacyRepo('apps/shop');
  write(dir, 'src/app.js', 'pending work\n');
  const result = await runCommitPrepare({
    args: [dir],
    options: { json: true, 'agent-safe': true, mode: 'headless', 'untrack-generated': true },
    logger: SILENT
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.generatedVersioned, 0);
  const staged = lines(git(dir, 'diff', '--cached', '--name-status'));
  assert.equal(staged.length, result.untrackedGenerated.length);
  assert.ok(staged.every((line) => line.startsWith('D\tapps/shop/.aioson/')), staged.join('\n'));
  assert.ok(result.untrackedGenerated.every((rel) => rel.startsWith('apps/shop/.aioson/')), 'paths read as git status prints them');
  assert.match(git(dir, 'status', '--porcelain'), / M apps\/shop\/src\/app\.js/, 'pending work stays out of it');
});

test('a walkthrough report enters git once, when its feature is archived', async () => {
  const dir = await legacyRepo();
  stopVersioning(dir, listVersionedGenerated(dir).map((item) => item.path));
  git(dir, 'commit', '-q', '-m', 'chore');
  write(dir, '.aioson/context/features.md', '# Features\n\n| slug | status | started | completed |\n|---|---|---|---|\n| orders | done | 2026-01-01 | 2026-01-02 |\n');
  fs.rmSync(path.join(dir, '.aioson/context/done/orders'), RM);
  const archived = await runFeatureArchive({ args: [dir], options: { feature: 'orders', 'keep-evidence': true }, logger: SILENT });
  assert.equal(archived.ok, true, JSON.stringify(archived.errors));
  const pending = lines(git(dir, 'status', '--porcelain', '-uall', '--', '.aioson/context/done/orders'));
  assert.ok(pending.some((line) => line.endsWith('.aioson/context/done/orders/dossier/browser/tour.json')), pending.join('\n'));
});

test('hygiene:scan offers the cleanup to @neo, and a project outside git is left alone', async () => {
  const dir = await legacyRepo();
  const scan = await runHygieneScan({ args: [dir], options: { json: true }, logger: SILENT });
  const item = scan.buckets.disk_footprint.find((entry) => entry.kind === 'versioned_generated');
  assert.equal(item.suggested_command, 'aioson storage:triage . --apply --dry-run');

  const plain = path.join(scratch, 'plain');
  write(plain, '.aioson/context/audit-code.json');
  assert.deepEqual(listVersionedGenerated(plain), []);
});
