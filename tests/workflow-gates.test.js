'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const {
  detectStack,
  computeImplementationFingerprint,
  runTechnicalGate,
  runPhaseProof,
  waivePhaseProof,
  formatGateError,
  EVIDENCE_RELATIVE_PATH
} = require('../src/workflow-gates');

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

describe('workflow-gates.js — detectStack', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-gates-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('detects TypeScript stack', async () => {
    await fs.writeFile(path.join(tmpDir, 'tsconfig.json'), '{}');
    const checks = await detectStack(tmpDir);
    assert.ok(checks.some((c) => c.id === 'tsc'));
  });

  it('detects Rust stack', async () => {
    await fs.writeFile(path.join(tmpDir, 'Cargo.toml'), '[package]');
    const checks = await detectStack(tmpDir);
    assert.ok(checks.some((c) => c.id === 'cargo-check'));
    assert.ok(checks.some((c) => c.id === 'cargo-test'));
    assert.ok(checks.find((c) => c.id === 'cargo-test').optional);
  });

  it('detects Node.js stack with npm scripts', async () => {
    const pkg = {
      name: 'test',
      scripts: { test: 'node --test', lint: 'eslint .', 'test:unit': 'jest' }
    };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const checks = await detectStack(tmpDir);
    assert.ok(checks.some((c) => c.id === 'npm-test'));
    assert.ok(checks.some((c) => c.id === 'npm-lint'));
    assert.ok(!checks.some((c) => c.id === 'npm-test-unit'), 'full test script supersedes unit duplication');
  });

  it('prefers one comprehensive npm ci script', async () => {
    const pkg = {
      name: 'test',
      scripts: { ci: 'npm run lint && npm test', test: 'node --test', lint: 'eslint .' }
    };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const checks = await detectStack(tmpDir);
    assert.deepEqual(checks.map((check) => check.id), ['npm-ci']);
  });

  it('skips npm test if script is an echo placeholder', async () => {
    const pkg = { name: 'test', scripts: { test: 'echo "Error: no test specified"' } };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const checks = await detectStack(tmpDir);
    assert.ok(!checks.some((c) => c.id === 'npm-test'));
  });

  it('detects Python stack', async () => {
    await fs.writeFile(path.join(tmpDir, 'pytest.ini'), '[pytest]');
    const checks = await detectStack(tmpDir);
    assert.ok(checks.some((c) => c.id === 'pytest'));
    assert.ok(checks.find((c) => c.id === 'pytest').optional);
  });

  it('detects Python stack via pyproject.toml', async () => {
    await fs.writeFile(path.join(tmpDir, 'pyproject.toml'), '[tool.pytest.ini_options]');
    const checks = await detectStack(tmpDir);
    assert.ok(checks.some((c) => c.id === 'pytest'));
  });

  it('returns empty array when no stack detected', async () => {
    const checks = await detectStack(tmpDir);
    assert.deepEqual(checks, []);
  });
});

describe('workflow-gates.js — runTechnicalGate', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-gates-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('returns forced ok when options.force is true', async () => {
    const result = await runTechnicalGate(tmpDir, 'dev', { force: true });
    assert.equal(result.ok, true);
    assert.equal(result.forced, true);
    assert.equal(result.stage, 'dev');
  });

  it('skips gate for non-dev/qa stages when stack exists', async () => {
    // Create a TypeScript stack so detectStack returns checks
    await fs.writeFile(path.join(tmpDir, 'tsconfig.json'), '{"compilerOptions": {}}');
    const result = await runTechnicalGate(tmpDir, 'product');
    assert.equal(result.ok, true);
    assert.ok(result.reason.includes('No technical gate for this stage'));
  });

  it('skips gate when no stack is detected regardless of stage', async () => {
    const result = await runTechnicalGate(tmpDir, 'product');
    assert.equal(result.ok, true);
    assert.ok(result.reason.includes('No detectable stack'));
  });

  it('skips when no stack is detected', async () => {
    const result = await runTechnicalGate(tmpDir, 'dev');
    assert.equal(result.ok, true);
    assert.ok(result.reason.includes('No detectable stack'));
  });

  // DEV used to complete without one test run: the first mechanical red came
  // at QA, after the handoff. A project that configured nothing now proves the
  // detected verification before DEV registers its stage.
  it('runs the detected verification at dev completion when the project configured nothing', async () => {
    const pkg = { name: 'test', scripts: { test: 'node --test' } };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const result = await runTechnicalGate(tmpDir, 'dev');
    assert.equal(result.ok, true);
    assert.equal(result.status, 'pass');
    assert.deepEqual(result.results.map((entry) => entry.check), ['npm-test']);
  });

  it('a red suite blocks dev completion', async () => {
    const pkg = { name: 'test', scripts: { test: 'node -e "process.exit(1)"' } };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const result = await runTechnicalGate(tmpDir, 'dev');
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.deepEqual(result.reasons, ['npm test failed']);
    assert.match(formatGateError(result), /Stage: @dev/);
  });

  it('a project with a quality configuration keeps deciding what dev runs', async () => {
    await ensureDir(path.join(tmpDir, '.aioson'));
    const pkg = { name: 'test', scripts: { test: 'node -e "process.exit(1)"' } };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const config = { schema_version: 1, checks: [{ id: 'suite', stage: 'qa', argv: ['node', '-e', 'process.exit(0)'] }] };
    await fs.writeFile(path.join(tmpDir, '.aioson/quality.json'), JSON.stringify(config));
    const result = await runTechnicalGate(tmpDir, 'dev');
    assert.equal(result.ok, true);
    assert.equal(result.status, 'not_run');
    assert.match(result.reason, /No compile gate/);
  });

  // A runner prints what failed, and its summary, at the end. The block kept
  // the first 60 lines: a suite with 100 passing lines hid its one failure.
  it('the block keeps the end of the output, where the failure is', async () => {
    await fs.writeFile(path.join(tmpDir, 'suite.js'), [
      "for (let i = 1; i <= 200; i += 1) console.log('ok ' + i + ' - passing case');",
      "console.error('not ok 201 - checkout total is rounded');",
      "console.error('AssertionError: expected 10.01 to equal 10');",
      // Never process.exit(): it drops the lines still on their way to the pipe.
      'process.exitCode = 1;',
      ''
    ].join('\n'));
    const pkg = { name: 'test', scripts: { test: 'node suite.js' } };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const block = formatGateError(await runTechnicalGate(tmpDir, 'qa'));
    assert.match(block, /not ok 201 - checkout total is rounded/);
    assert.match(block, /AssertionError: expected 10\.01 to equal 10/);
    assert.match(block, /ok 200 - passing case/);
    assert.match(block, /\.\.\. \(\d+ line\(s\) omitted; the end of the output follows\)/);
    assert.doesNotMatch(block, /ok 100 - passing case/);
    assert.ok(block.split('\n').length < 110, 'the block stays bounded');
  });

  // A verification that cannot finish (here: it floods the output buffer and
  // is stopped) is no verdict. DEV names it, lets QA decide, and does not pay
  // for the same hang again.
  it('at dev a detected verification that cannot finish is named, not a block, and not paid twice', async () => {
    await ensureDir(path.join(tmpDir, '.aioson', 'runtime'));
    await fs.writeFile(path.join(tmpDir, 'flood.js'), [
      "require('node:fs').appendFileSync('.aioson/runtime/runs.txt', 'run\\n');",
      "process.stdout.write('x'.repeat(5 * 1024 * 1024) + '\\n');",
      ''
    ].join('\n'));
    const pkg = { name: 'test', scripts: { test: 'node flood.js' } };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const first = await runTechnicalGate(tmpDir, 'dev');
    assert.equal(first.ok, true);
    assert.equal(first.status, 'warn');
    assert.match(first.warnings[0], /npm test proved nothing at DEV .*QA runs it/);
    const second = await runTechnicalGate(tmpDir, 'dev');
    assert.equal(second.ok, true);
    assert.equal(second.results[0].status, 'not_run');
    assert.match(second.warnings[0], /its last run did not finish/);
    const runs = await fs.readFile(path.join(tmpDir, '.aioson/runtime/runs.txt'), 'utf8');
    assert.equal(runs.trim().split(/\r?\n/).length, 1, 'the second dev completion did not run it again');
    const qa = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(qa.ok, false, 'QA still owns the verdict');
    assert.equal(qa.status, 'error');
  });

  it('runs configured commands for an unknown stack, with required failures and optional warnings', async () => {
    await ensureDir(path.join(tmpDir, '.aioson'));
    await fs.writeFile(path.join(tmpDir, 'go.mod'), 'module example.local/project\n');
    const configPath = path.join(tmpDir, '.aioson/quality.json');
    const config = { schema_version: 1, checks: [{ id: 'native-tests', argv: ['node', '-e', 'console.error("assertion failed");process.exit(1)'] }] };
    await fs.writeFile(configPath, JSON.stringify(config));
    const dev = await runTechnicalGate(tmpDir, 'dev');
    assert.equal(dev.status, 'not_run');
    const qa = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(qa.ok, false);
    assert.equal(qa.status, 'fail');
    assert.equal(qa.results[0].exit_code, 1);
    assert.match(qa.results[0].output, /assertion failed/);
    assert.ok(qa.result_path);
    config.checks[0].required = false;
    await fs.writeFile(configPath, JSON.stringify(config));
    const advisory = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(advisory.ok, true);
    assert.equal(advisory.status, 'warn');
    assert.equal(advisory.results[0].ok, false);
    await fs.writeFile(configPath, '{');
    assert.equal((await runTechnicalGate(tmpDir, 'qa')).status, 'error');
    const forced = await runTechnicalGate(tmpDir, 'qa', { force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.status, 'not_run');
  });

  it('invalidates cached evidence when code or configured commands change and rejects edits during a check', async () => {
    await ensureDir(path.join(tmpDir, '.aioson'));
    await fs.writeFile(path.join(tmpDir, 'app.cjs'), 'module.exports = 1;');
    await fs.writeFile(path.join(tmpDir, 'check.cjs'), 'require("node:assert/strict").equal(require("./app.cjs"),1);');
    const config = { schema_version: 1, checks: [{ id: 'tests', argv: ['node', 'check.cjs'] }] };
    const configPath = path.join(tmpDir, '.aioson/quality.json');
    await fs.writeFile(configPath, JSON.stringify(config));
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=AIOSON Test', '-c', 'user.email=test@aioson.local', 'commit', '-m', 'fixture'], { cwd: tmpDir, stdio: 'ignore' });
    const first = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(first.ok, true);
    assert.equal((await runTechnicalGate(tmpDir, 'qa')).cached, true);
    await fs.writeFile(path.join(tmpDir, 'app.cjs'), 'module.exports = 2;');
    assert.equal((await runTechnicalGate(tmpDir, 'qa')).status, 'fail');
    config.checks[0].argv = ['node', '-e', 'process.exit(0)'];
    await fs.writeFile(configPath, JSON.stringify(config));
    const newCommand = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(newCommand.cached, false);
    assert.equal(newCommand.status, 'pass');
    config.checks[0].argv = ['node', '-e', 'require("node:fs").writeFileSync("app.cjs","module.exports = 3;")'];
    await fs.writeFile(configPath, JSON.stringify(config));
    const changedDuringRun = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(changedDuringRun.status, 'error');
    assert.equal(changedDuringRun.blocked, true);
    assert.ok(changedDuringRun.reasons.includes('implementation_changed_during_checks'));
  });

  // Two chats on one folder: the second edits a file, or commits, while the
  // first one's gate runs its checks. The block stays (the result cannot be
  // tied to one snapshot) but it names what moved, instead of a bare reason.
  async function gitProject(files, checkArgv) {
    await ensureDir(path.join(tmpDir, '.aioson'));
    for (const [name, content] of Object.entries(files)) {
      await ensureDir(path.dirname(path.join(tmpDir, name)));
      await fs.writeFile(path.join(tmpDir, name), content);
    }
    await fs.writeFile(path.join(tmpDir, '.aioson/quality.json'), JSON.stringify({ schema_version: 1, checks: [{ id: 'tests', argv: checkArgv }] }));
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=AIOSON Test', '-c', 'user.email=test@aioson.local', 'commit', '-m', 'fixture'], { cwd: tmpDir, stdio: 'ignore' });
  }

  it('names the file another session edited while the checks ran', async () => {
    await gitProject(
      { 'src/auth/login.js': 'module.exports = 1;\n', 'src/billing/invoice.js': 'module.exports = 1;\n' },
      ['node', '-e', 'require("node:fs").appendFileSync("src/auth/login.js", "// the other chat\\n")']
    );
    const blocked = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(blocked.status, 'error');
    assert.equal(blocked.blocked, true);
    assert.ok(blocked.reasons.includes('implementation_changed_during_checks'), 'the reason stays the one the gate always gave');
    assert.deepEqual(blocked.source_change.paths, ['src/auth/login.js']);
    assert.equal(blocked.source_change.head_changed, false);
    assert.match(blocked.source_change.message, /src\/auth\/login\.js changed while the checks ran/);
    assert.match(blocked.source_change.message, /parallel-sessions\.md/);
    const printed = formatGateError(blocked);
    assert.match(printed, /implementation_changed_during_checks/);
    assert.match(printed, /src\/auth\/login\.js changed while the checks ran/);
  });

  it('says HEAD moved when another session committed while the checks ran', async () => {
    await gitProject(
      { 'app.cjs': 'module.exports = 1;\n' },
      ['node', '-e', 'require("node:child_process").execFileSync("git", ["-c", "user.name=Other", "-c", "user.email=other@aioson.local", "commit", "--allow-empty", "-qm", "other chat"], { stdio: "ignore" })']
    );
    const blocked = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(blocked.status, 'error');
    assert.equal(blocked.source_change.head_changed, true);
    assert.deepEqual(blocked.source_change.paths, []);
    assert.match(blocked.source_change.message, /HEAD moved/);
  });

  it('adds no source_change to a run nobody touched, and keeps the framework state out of the diagnosis', async () => {
    await gitProject(
      { 'app.cjs': 'module.exports = 1;\n' },
      ['node', '-e', 'require("node:fs").mkdirSync(".aioson/context", { recursive: true }); require("node:fs").writeFileSync(".aioson/context/project-pulse.md", "pulse")']
    );
    const run = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(run.ok, true);
    assert.equal(run.status, 'pass');
    assert.equal(run.source_change, undefined);
  });

  it('fingerprints untracked files relative to a nested project rather than the repository root', async () => {
    await fs.writeFile(path.join(tmpDir, 'root.txt'), 'root');
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'user.name=AIOSON Test', '-c', 'user.email=test@aioson.local', 'commit', '-m', 'fixture'], { cwd: tmpDir, stdio: 'ignore' });
    const nested = path.join(tmpDir, 'packages', 'app');
    await ensureDir(nested);
    await fs.writeFile(path.join(nested, 'new.cjs'), 'module.exports=1;');
    const first = computeImplementationFingerprint(nested, []);
    assert.match(first, /^sha256:/);
    await fs.writeFile(path.join(nested, 'new.cjs'), 'module.exports=2;');
    assert.notEqual(computeImplementationFingerprint(nested, []), first);
  });

  it('runs checks for qa stage with Node.js stack', async () => {
    const pkg = { name: 'test', scripts: { test: 'node --test' } };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const result = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(result.ok, true);
    assert.ok(result.results.length > 0);
    assert.ok(result.results.some((entry) => entry.check === 'npm-test'));
  });

  it('QA verification failures are blocking', async () => {
    const pkg = { name: 'test', scripts: { test: 'node -e "process.exit(1)"' } };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const result = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.deepEqual(result.reasons, ['npm test failed']);
  });

  it('reuses successful QA evidence for the same implementation fingerprint', async () => {
    const pkg = {
      name: 'test',
      scripts: {
        test: 'node -e "const fs=require(\'fs\'); const p=\'runs.txt\'; fs.appendFileSync(p, \'run\\\\n\')"'
      }
    };
    await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify(pkg, null, 2));
    const first = await runTechnicalGate(tmpDir, 'qa', { fingerprint: 'sha256:fixed' });
    const second = await runTechnicalGate(tmpDir, 'qa', { fingerprint: 'sha256:fixed' });
    const runs = await fs.readFile(path.join(tmpDir, 'runs.txt'), 'utf8');
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
    assert.equal(runs.trim().split(/\r?\n/).length, 1);
  });

  it('fingerprint ignores workflow evidence but changes with implementation files', async () => {
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{"name":"fingerprint"}\n');
    await fs.writeFile(path.join(tmpDir, 'index.js'), 'module.exports = 1;\n');
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=AIOSON Test', '-c', 'user.email=test@aioson.local', 'commit', '-m', 'fixture'],
      { cwd: tmpDir, stdio: 'ignore' }
    );
    const checks = [{ id: 'fixture', command: 'node --test' }];
    const before = computeImplementationFingerprint(tmpDir, checks);

    await ensureDir(path.join(tmpDir, '.aioson', 'runtime'));
    await ensureDir(path.join(tmpDir, '.aioson', 'context'));
    await fs.writeFile(path.join(tmpDir, '.aioson', 'runtime', 'technical-evidence.json'), '{}\n');
    await fs.writeFile(path.join(tmpDir, '.aioson', 'context', 'qa-report-demo.md'), 'PASS\n');
    const afterEvidence = computeImplementationFingerprint(tmpDir, checks);
    await fs.writeFile(path.join(tmpDir, 'index.js'), 'module.exports = 2;\n');
    const afterCode = computeImplementationFingerprint(tmpDir, checks);

    assert.match(before, /^sha256:/);
    assert.equal(afterEvidence, before);
    assert.notEqual(afterCode, before);
  });

  it('fingerprint fails safe instead of reading oversized untracked files into memory', async () => {
    await fs.writeFile(path.join(tmpDir, 'package.json'), '{"name":"fingerprint-limits"}\n');
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['add', 'package.json'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'user.name=AIOSON Test', '-c', 'user.email=test@aioson.local', 'commit', '-m', 'fixture'],
      { cwd: tmpDir, stdio: 'ignore' }
    );
    await fs.writeFile(path.join(tmpDir, 'large-untracked.bin'), Buffer.alloc(32, 1));

    const fingerprint = computeImplementationFingerprint(
      tmpDir,
      [{ id: 'fixture', command: 'node --test' }],
      { maxFileBytes: 16, maxTotalBytes: 64 }
    );

    assert.equal(fingerprint, null);
  });

  it('blocks dev stage when TypeScript compilation fails', async () => {
    await fs.writeFile(path.join(tmpDir, 'tsconfig.json'), '{"compilerOptions": {}}');
    // Create a TS file with syntax error to make tsc fail
    await fs.writeFile(path.join(tmpDir, 'index.ts'), 'const x: = 1;');
    const result = await runTechnicalGate(tmpDir, 'dev');
    assert.equal(result.ok, false);
    assert.equal(result.blocked, true);
    assert.ok(result.reasons.length > 0);
  });
});

// One committed project whose `npm test` counts its runs outside the
// fingerprinted tree and fails while a `broken.flag` file exists.
async function suiteProject(dir) {
  await ensureDir(path.join(dir, '.aioson', 'runtime'));
  await fs.writeFile(path.join(dir, 'suite.js'), [
    "const fs = require('node:fs');",
    "fs.appendFileSync('.aioson/runtime/runs.txt', 'run\\n');",
    "if (fs.existsSync('broken.flag')) { console.error('not ok 1 - cart total'); process.exit(1); }",
    "console.log('ok 1 - cart total');",
    ''
  ].join('\n'));
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'suite', scripts: { test: 'node suite.js' } }, null, 2));
  await fs.writeFile(path.join(dir, 'index.js'), 'module.exports = 1;\n');
  await fs.writeFile(path.join(dir, '.gitignore'), '.aioson/runtime/\n');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['-c', 'user.name=AIOSON Test', '-c', 'user.email=test@aioson.local', 'commit', '-m', 'fixture'], { cwd: dir, stdio: 'ignore' });
  return {
    runs: async () => (await fs.readFile(path.join(dir, '.aioson/runtime/runs.txt'), 'utf8').catch(() => '')).split(/\r?\n/).filter(Boolean).length,
    edit: (value) => fs.writeFile(path.join(dir, 'index.js'), `module.exports = ${value};\n`),
    breakIt: () => fs.writeFile(path.join(dir, 'broken.flag'), 'x\n'),
    fixIt: () => fs.rm(path.join(dir, 'broken.flag'), { force: true })
  };
}

describe('workflow-gates.js — one proof per tree, across DEV and QA', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-gates-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('QA reuses what DEV proved on the same tree and runs again after an edit', async () => {
    const project = await suiteProject(tmpDir);
    const dev = await runTechnicalGate(tmpDir, 'dev');
    assert.equal(dev.status, 'pass');
    assert.equal(dev.cached, false);
    assert.equal(await project.runs(), 1);

    const qa = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(qa.ok, true);
    assert.equal(qa.cached, true, 'nothing ran at QA');
    assert.equal(qa.results[0].cached, true);
    assert.equal(await project.runs(), 1);

    await project.edit(2);
    const again = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(again.cached, false);
    assert.equal(await project.runs(), 2, 'a changed tree is measured again');
  });

  it('says what it is about to run, with the last measure, and stays quiet when nothing runs', async () => {
    const project = await suiteProject(tmpDir);
    const lines = [];
    await runTechnicalGate(tmpDir, 'dev', { onProgress: (line) => lines.push(line) });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[Technical Gate\] running npm test — not measured here yet, a suite can take minutes; this command returns when it ends\.$/);

    await runTechnicalGate(tmpDir, 'qa', { onProgress: (line) => lines.push(line) });
    assert.equal(lines.length, 1, 'a reused proof announces nothing');

    await project.edit(2);
    await runTechnicalGate(tmpDir, 'qa', { onProgress: (line) => lines.push(line) });
    assert.match(lines[1], /running npm test — its last run here took \d+s;/);
  });

  it('QA never reuses a red or a proof from another tree', async () => {
    const project = await suiteProject(tmpDir);
    await project.breakIt();
    assert.equal((await runTechnicalGate(tmpDir, 'dev')).ok, false);
    const qa = await runTechnicalGate(tmpDir, 'qa');
    assert.equal(qa.ok, false, 'a red check is never evidence');
    assert.equal(await project.runs(), 2);

    await project.fixIt();
    assert.equal((await runTechnicalGate(tmpDir, 'dev')).status, 'pass');
    await project.breakIt();
    assert.equal((await runTechnicalGate(tmpDir, 'qa')).ok, false, 'the green tree is gone');
  });

  it('cache:false neither reads nor writes the proof', async () => {
    const project = await suiteProject(tmpDir);
    await runTechnicalGate(tmpDir, 'dev', { cache: false });
    await runTechnicalGate(tmpDir, 'qa', { cache: false });
    assert.equal(await project.runs(), 2);
    await assert.rejects(fs.access(path.join(tmpDir, EVIDENCE_RELATIVE_PATH)));
  });
});

describe('workflow-gates.js — runPhaseProof', () => {
  let tmpDir;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'workflow-gates-test-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('answers not_run without a stack and off with a zero budget', async () => {
    assert.equal((await runPhaseProof(tmpDir, { env: {} })).status, 'not_run');
    await suiteProject(tmpDir);
    assert.equal((await runPhaseProof(tmpDir, { env: { AIOSON_PHASE_PROOF_BUDGET_MS: '0' } })).status, 'off');
  });

  it('never runs a check nobody measured in this project', async () => {
    const project = await suiteProject(tmpDir);
    const proof = await runPhaseProof(tmpDir, { env: {} });
    assert.equal(proof.status, 'deferred');
    assert.deepEqual(proof.deferred, [{ id: 'npm-test', reason: 'not measured in this project yet' }]);
    assert.equal(await project.runs(), 0);
  });

  it('runs a measured check that fits the budget, and costs nothing on an unchanged tree', async () => {
    const project = await suiteProject(tmpDir);
    await runTechnicalGate(tmpDir, 'dev');
    const still = await runPhaseProof(tmpDir, { env: { AIOSON_PHASE_PROOF_BUDGET_MS: '1' } });
    assert.equal(still.status, 'pass', 'a check green on this tree fits any budget');
    assert.equal(still.checks[0].cached, true);
    assert.equal(await project.runs(), 1);

    await project.edit(2);
    const proof = await runPhaseProof(tmpDir, { env: {} });
    assert.equal(proof.status, 'pass');
    assert.equal(proof.checks[0].cached, false);
    assert.equal(await project.runs(), 2);
  });

  it('defers a measured check that does not fit the budget', async () => {
    const project = await suiteProject(tmpDir);
    await runTechnicalGate(tmpDir, 'dev');
    await project.edit(2);
    const proof = await runPhaseProof(tmpDir, { env: { AIOSON_PHASE_PROOF_BUDGET_MS: '1' } });
    assert.equal(proof.status, 'deferred');
    assert.match(proof.deferred[0].reason, /its last run took \d+s, over what the phase budget has left/);
    assert.equal(await project.runs(), 1);
  });

  it('blocks a check that was green and is red now, until the red is accepted or fixed', async () => {
    const project = await suiteProject(tmpDir);
    await runTechnicalGate(tmpDir, 'dev');
    await project.breakIt();
    const proof = await runPhaseProof(tmpDir, { env: {} });
    assert.equal(proof.status, 'fail');
    assert.deepEqual(proof.broken, ['npm-test']);
    assert.match(proof.block, /\[Phase Proof BLOCKED\]/);
    assert.match(proof.block, /not ok 1 - cart total/);
    assert.match(proof.block, /--unproven="<why>"/);
    assert.equal((await runPhaseProof(tmpDir, { env: {} })).status, 'fail', 'asking again does not open the boundary');

    assert.deepEqual(await waivePhaseProof(tmpDir), ['npm-test']);
    const accepted = await runPhaseProof(tmpDir, { env: {} });
    assert.equal(accepted.status, 'unproven', 'an accepted red is not asked about twice');
    assert.match(accepted.unproven[0], /npm test is red/);
    assert.equal((await runTechnicalGate(tmpDir, 'dev')).ok, false, 'the end of DEV still blocks on it');

    await project.fixIt();
    assert.equal((await runPhaseProof(tmpDir, { env: {} })).status, 'pass');
    await project.breakIt();
    assert.equal((await runPhaseProof(tmpDir, { env: {} })).status, 'fail', 'green again, so a new red is the phase\'s');
  });

  it('does not blame the phase for a check that was never green here', async () => {
    const project = await suiteProject(tmpDir);
    await project.breakIt();
    assert.equal((await runTechnicalGate(tmpDir, 'dev')).ok, false);
    await project.edit(2);
    const proof = await runPhaseProof(tmpDir, { env: {} });
    assert.equal(proof.status, 'unproven');
    assert.equal(proof.block, undefined);
    assert.deepEqual(await waivePhaseProof(tmpDir), [], 'nothing to accept');
  });
});

describe('workflow-gates.js — formatGateError', () => {
  it('formats blocked gate with reasons and results', () => {
    const gateResult = {
      stage: 'dev',
      reasons: ['npm test failed'],
      results: [
        { ok: false, name: 'npm test', command: 'npm test', output: 'Error: 1 test failed' }
      ]
    };
    const msg = formatGateError(gateResult);
    assert.ok(msg.includes('[Technical Gate BLOCKED]'));
    assert.ok(msg.includes('Stage: @dev'));
    assert.ok(msg.includes('npm test failed'));
    assert.ok(msg.includes('Fix the errors above'));
    assert.ok(msg.includes('--force'));
    assert.ok(msg.includes('[npm test] npm test'));
    assert.ok(!msg.includes('$npm test'));
  });
});
