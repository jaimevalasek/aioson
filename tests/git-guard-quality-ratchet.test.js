'use strict';

// The CI ratchet (quality:static) kept main red for weeks because nothing ran
// it before a commit landed. A project that names its reviewed baseline in the
// guard policy now gets the same ratchet on the staged code, at commit time.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runGitGuard } = require('../src/commands/git-guard');
const { classifyFindings } = require('../src/lib/quality/result');

async function makeRepo(policy) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-guard-quality-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  if (policy) await stage(dir, '.aioson/git-guard.json', `${JSON.stringify({ version: 1, ...policy }, null, 2)}\n`);
  return dir;
}

async function stage(dir, relPath, content) {
  const target = path.join(dir, relPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content, 'utf8');
  execFileSync('git', ['add', '--', relPath], { cwd: dir, stdio: 'ignore' });
}

const quiet = { log() {}, error() {} };

function stubAudit(result) {
  const calls = [];
  const audit = async (root, options) => {
    calls.push({ root, options });
    return { result: { measurement: { status: 'pass' }, advisory: [], findings: [], ...result } };
  };
  return { audit, calls };
}

async function guard(dir, qualityAudit) {
  try {
    return await runGitGuard({ args: [dir], options: { json: true, qualityAudit }, logger: quiet });
  } finally {
    process.exitCode = 0;
  }
}

test('a policy without qualityBaseline never runs the quality provider', async () => {
  const dir = await makeRepo({});
  try {
    await stage(dir, 'src/a.js', 'module.exports = 1;\n');
    const { audit, calls } = stubAudit({});
    const result = await guard(dir, audit);
    assert.equal(result.ok, true);
    assert.equal(result.quality, null);
    assert.equal(calls.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a staged function that grew past the baseline blocks the commit and names the growth', async () => {
  const dir = await makeRepo({ qualityBaseline: '.quality/fallow-baseline.json' });
  try {
    await stage(dir, 'src/cli.js', 'module.exports = 1;\n');
    await stage(dir, 'docs/notes.md', '# notes\n');
    const { audit, calls } = stubAudit({
      findings: [
        { classification: 'new', rule: 'complexity', category: 'complexity', severity: 'critical', path: 'src/cli.js', line: 9, symbol: 'main', message: 'Complexity: main', metrics: { cyclomatic: 820, line_count: 1027 }, baseline_metrics: { cyclomatic: 774, line_count: 975 } },
        { classification: 'baseline', rule: 'unused-exports', category: 'dead-code', severity: 'medium', path: 'src/cli.js', line: 3, symbol: 'old', message: 'unused-exports: old' },
        { classification: 'unknown', rule: 'unused-exports', category: 'dead-code', severity: 'medium', path: 'src/other.js', line: 1, symbol: 'x', message: 'unused-exports: x' }
      ]
    });
    const result = await guard(dir, audit);
    assert.equal(result.ok, false);
    assert.equal(result.quality.status, 'fail');
    assert.deepEqual(result.quality.checked, ['src/cli.js'], 'only staged code is measured');
    assert.equal(calls[0].options.changed, 'src/cli.js');
    assert.equal(calls[0].options['no-persist'], true, 'the guard never writes a report');
    assert.equal(calls[0].options.baseline, '.quality/fallow-baseline.json');
    assert.equal(result.errors.length, 1, 'a recorded finding and one outside the staged files do not block');
    assert.match(result.errors[0].reason, /main grew past its recorded quality baseline \(cyclomatic 774 -> 820, line_count 975 -> 1027\)/);
    assert.equal(result.errors[0].id, 'quality_complexity');
    assert.deepEqual(result.suggestedCommands, [], 'unstaging is never the remedy for a quality finding');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a new finding in staged code blocks with the provider action', async () => {
  const dir = await makeRepo({ qualityBaseline: '.quality/fallow-baseline.json' });
  try {
    await stage(dir, 'src/a.js', 'module.exports = { a: 1 };\n');
    const { audit } = stubAudit({
      findings: [{ classification: 'new', rule: 'unused-exports', category: 'dead-code', severity: 'medium', path: 'src/a.js', line: 1, symbol: 'a', message: 'unused-exports: a', action: 'Remove the unused export from the public API' }]
    });
    const result = await guard(dir, audit);
    assert.equal(result.ok, false);
    assert.match(result.errors[0].reason, /unused-exports: a is newer than the quality baseline: Remove the unused export/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a commit without code skips the provider entirely', async () => {
  const dir = await makeRepo({ qualityBaseline: '.quality/fallow-baseline.json' });
  try {
    await stage(dir, 'README.md', '# hello\n');
    const { audit, calls } = stubAudit({});
    const result = await guard(dir, audit);
    assert.equal(result.ok, true);
    assert.equal(result.quality.status, 'skipped');
    assert.equal(calls.length, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a provider that cannot measure never blocks the commit', async () => {
  const dir = await makeRepo({ qualityBaseline: '.quality/fallow-baseline.json' });
  try {
    await stage(dir, 'src/a.js', 'module.exports = 1;\n');
    const missing = stubAudit({ measurement: { status: 'not_run', reason: 'provider_missing' }, advisory: ['Provider `fallow` was not found locally.'] });
    const notRun = await guard(dir, missing.audit);
    assert.equal(notRun.ok, true);
    assert.equal(notRun.quality.status, 'not_measured');
    assert.match(notRun.quality.reason, /not found locally/);

    const crashed = await guard(dir, async () => { throw new Error('Baseline provider version mismatch.'); });
    assert.equal(crashed.ok, true);
    assert.equal(crashed.quality.status, 'not_measured');
    assert.match(crashed.quality.reason, /version mismatch/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('qualityBaseline must stay inside the project', async () => {
  for (const bad of ['../elsewhere.json', '/etc/baseline.json', 'C:/baseline.json', 42]) {
    const dir = await makeRepo({ qualityBaseline: bad });
    try {
      await stage(dir, 'src/a.js', 'module.exports = 1;\n');
      const result = await guard(dir, stubAudit({}).audit);
      assert.equal(result.ok, false, String(bad));
      assert.equal(result.error, 'git_guard_failed');
      assert.match(result.message, /qualityBaseline/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

test('a recorded finding that grew carries its baseline metrics; an unchanged one does not', () => {
  const recorded = { path: 'src/cli.js', rule: 'complexity', symbol: 'main', category: 'complexity', message: 'Complexity: main', severity: 'critical', metrics: { cyclomatic: 774 } };
  const [grown] = classifyFindings([{ ...recorded, metrics: { cyclomatic: 820 } }], [recorded], [], { all: true });
  assert.equal(grown.classification, 'new');
  assert.deepEqual(grown.baseline_metrics, { cyclomatic: 774 });
  const [same] = classifyFindings([{ ...recorded }], [recorded], [], { all: true });
  assert.equal(same.classification, 'baseline');
  assert.equal('baseline_metrics' in same, false);
});
