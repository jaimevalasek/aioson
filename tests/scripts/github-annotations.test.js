'use strict';

// CI logs need a login; check-run annotations do not. These pin what CI writes
// as annotations: one per failing leaf test, one per static finding.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const annotations = require('../../scripts/testing/github-annotations');

// A Windows absolute path reads as a URL scheme ("c:") to the reporter loader.
const REPORTER = pathToFileURL(path.resolve(__dirname, '..', '..', 'scripts', 'testing', 'github-annotations.js')).href;

test('an annotation escapes its properties and its message', () => {
  assert.equal(
    annotations.formatAnnotation({ file: 'src/a,b.js', line: 3, title: 'x: y', message: '50% done\nnext' }),
    '::error file=src/a%2Cb.js,line=3,title=x%3A y::50%25 done%0Anext'
  );
  assert.equal(annotations.formatAnnotation({ message: 'plain' }), '::error::plain');
});

test('a parent that failed only because a subtest failed is not annotated', () => {
  assert.equal(annotations.testFailureAnnotation({ name: 'suite', details: { error: { failureType: 'subtestsFailed' } } }), null);
  const leaf = annotations.testFailureAnnotation({
    name: 'adds', file: path.join(process.cwd(), 'tests', 'a.test.js'), line: 7,
    details: { error: { failureType: 'testCodeFailure', cause: { message: 'Expected 2\nActual 3' } } }
  }, process.cwd());
  assert.deepEqual(leaf, { file: 'tests/a.test.js', line: 7, title: 'test failed: adds', message: 'Expected 2\nActual 3' });
});

test('the reporter annotates each failing leaf test of a real run', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-gh-annotations-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'sample.test.js'), [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "test('passes', () => {});",
    "test('group', async (t) => {",
    "  await t.test('breaks', () => { assert.equal(1, 2); });",
    '});',
    ''
  ].join('\n'), 'utf8');
  // A child inheriting NODE_TEST_CONTEXT believes it runs inside this file's runner and skips its files.
  const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['--test', `--test-reporter=${REPORTER}`, 'sample.test.js'], { cwd: dir, encoding: 'utf8', env });
  const lines = run.stdout.split('\n').filter((line) => line.startsWith('::error'));
  assert.equal(lines.length, 1, run.stdout + run.stderr);
  assert.match(lines[0], /^::error file=sample\.test\.js,line=5,title=test failed%3A breaks::/);
  assert.notEqual(run.status, 0, 'the reporter never turns a red run green');
});

// CI runs `npm test` (--test-force-exit) with the spec reporter and this one on
// stdout. That pair dropped whatever this reporter kept for the end: a red CI
// run (2026-11-30) carried no annotation and no summary line.
test('in the CI command shape, every failure still reaches the annotations and the step summary', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-gh-annotations-ci-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'sample.test.js'), [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "test('passes', () => {});",
    ...Array.from({ length: 11 }, (_, i) => `test('breaks ${i}', () => { assert.equal(${i}, -1); });`),
    '// A handle left open, as suite files do: only --test-force-exit ends this run.',
    'setInterval(() => {}, 1000);',
    ''
  ].join('\n'), 'utf8');
  const summary = path.join(dir, 'summary.md');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: summary };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, [
    '--test', '--test-force-exit',
    '--test-reporter=spec', '--test-reporter-destination=stdout',
    `--test-reporter=${REPORTER}`, '--test-reporter-destination=stdout',
    'sample.test.js'
  ], { cwd: dir, encoding: 'utf8', env, timeout: 60000 });
  assert.notEqual(run.status, 0, run.stdout + run.stderr);
  const lines = run.stdout.split('\n').filter((line) => line.startsWith('::error'));
  // Nine written as they happened; the tenth line counts the rest when the run lets it through.
  assert.ok(lines.length >= 9, run.stdout);
  assert.match(lines[0], /^::error file=sample\.test\.js,line=4,title=test failed%3A breaks 0::/);
  const written = await fs.readFile(summary, 'utf8');
  assert.match(written, /^### Failing tests\n\n/);
  assert.equal(written.split('\n').filter((line) => line.startsWith('- `sample.test.js:')).length, 11, written);
});

test('more failures than GitHub keeps: nine annotations and one that counts the rest', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-gh-annotations-cap-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'sample.test.js'), [
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    ...Array.from({ length: 12 }, (_, i) => `test('breaks ${i}', () => { assert.equal(${i}, -1); });`),
    ''
  ].join('\n'), 'utf8');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: '' };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['--test', `--test-reporter=${REPORTER}`, 'sample.test.js'], { cwd: dir, encoding: 'utf8', env, timeout: 60000 });
  const lines = run.stdout.split('\n').filter((line) => line.startsWith('::error'));
  assert.equal(lines.length, 10, run.stdout);
  assert.match(lines[8], /breaks 8::/);
  assert.match(lines[9], /^::error title=3 more failing tests::3 more failing tests not annotated here/);
});

test('static findings: a counting head, the worst first, growth named, ten at most', () => {
  const finding = (i, extra = {}) => ({ classification: 'new', rule: 'unused-exports', category: 'dead-code', severity: 'medium', path: `src/f${i}.js`, line: i, symbol: `s${i}`, message: `unused-exports: s${i}`, ...extra });
  const audit = {
    findings: [
      ...Array.from({ length: 12 }, (_, i) => finding(i)),
      finding(99, { rule: 'complexity', category: 'complexity', severity: 'critical', symbol: 'main', message: 'Complexity: main', metrics: { cyclomatic: 820 }, baseline_metrics: { cyclomatic: 774 } }),
      { ...finding(100), classification: 'baseline' }
    ]
  };
  const list = annotations.qualityAnnotations(audit);
  assert.equal(list.length, 10);
  assert.match(list[0].title, /13 findings newer than the baseline/);
  assert.match(list[0].message, /12 unused-exports, 1 complexity/);
  assert.equal(list[1].file, 'src/f99.js');
  assert.match(list[1].message, /main grew past the quality baseline: cyclomatic 774 -> 820/);
  assert.match(list[9].title, /5 more static findings/);
  assert.deepEqual(annotations.qualityAnnotations({ findings: [{ ...finding(1), classification: 'baseline' }] }), []);
});
