'use strict';

// A reader that stops early — `aioson op:list --json | head`,
// `| Select-Object -First 1` — closes the CLI's stdout while it is still
// writing. The next write failed with EPIPE and the process died with a stack
// trace and exit 1, as if the command itself had failed. The CLI entry now
// treats a closed stdout as the reader's "enough": it ends quietly with the
// exit code the command already had. Any other stdout error still fails loudly.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

// The operator store lives under the home directory: a temporary one, never the real ~/.aioson.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-stdout-closed-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME);
process.env.HOME = HOME;
process.env.USERPROFILE = HOME;
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const { serializeDecision, decisionPath } = require('../src/operator-memory/decision');
const { ensureStorageTree } = require('../src/operator-memory/storage');
const { regenerateIndex } = require('../src/operator-memory/index-md');

const BIN = path.join(__dirname, '..', 'bin', 'aioson.js');
const IDENTITY = 'stdout-closed-bot';
const ENV = { ...process.env, HOME, USERPROFILE: HOME, AIOSON_OPERATOR_ID: IDENTITY, AIOSON_OPERATOR_MEMORY: 'false' };

// Far more than any pipe buffer holds (about 600 KB of JSON, ten 64 KB
// buffers): the CLI is still writing when the reader goes away, on every OS.
function seedManyDecisions() {
  ensureStorageTree(IDENTITY);
  const at = new Date().toISOString();
  for (let i = 0; i < 500; i += 1) {
    const slug = `keep-the-pipeline-rule-${String(i).padStart(4, '0')}`;
    const body = `Keep the deploy pipeline on the managed runner for service ${i}. ${'Long rationale text. '.repeat(22)}`;
    fs.writeFileSync(decisionPath(IDENTITY, slug), serializeDecision({
      slug, signal_type: 'authorization', promoted_at: at, last_reinforced: at, reinforcement_count: 0,
      category: 'default', source_agent: 'dev', quotes: ['q'], body, title: body, feature_slug: null, scope: 'operator'
    }));
  }
  regenerateIndex(IDENTITY);
}
seedManyDecisions();

// Runs the CLI with stdout piped and closes the pipe after the first chunk, as `| head -1` does.
function runAndCloseAfterFirstChunk(args, { preload } = {}) {
  return new Promise((resolve, reject) => {
    const argv = preload ? ['--require', preload, BIN, ...args] : [BIN, ...args];
    const child = spawn(process.execPath, argv, { cwd: TMP, env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let chunks = 0;
    child.stderr.on('data', (data) => { stderr += data; });
    child.stdout.on('data', () => {
      chunks += 1;
      if (chunks === 1) child.stdout.destroy();
    });
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, stderr, chunks }));
  });
}

function assertQuietEnd(run, expectedStatus) {
  assert.ok(run.chunks >= 1, 'the reader got the first chunk');
  assert.doesNotMatch(run.stderr, /EPIPE|broken pipe|Unhandled 'error'|\n\s+at /, `no stack trace: ${run.stderr}`);
  assert.equal(run.signal, null);
  assert.equal(run.status, expectedStatus, run.stderr);
}

test('op:list --json closed after the first chunk ends quietly with exit 0', async () => {
  assertQuietEnd(await runAndCloseAfterFirstChunk(['op:list', '--json', '--all']), 0);
});

test('a command printing through the logger (op:list --format=json) ends quietly with exit 0', async () => {
  assertQuietEnd(await runAndCloseAfterFirstChunk(['op:list', '--format=json', '--all']), 0);
});

// Some commands write to the process.stdout stream directly; there the EPIPE
// arrives as an 'error' event. A preloaded writer stands in for them, and its
// exit code 3 stands for a command that had already failed: the code stays.
test('a closed stdout under a stream writer ends quietly and keeps an earlier failure code', async () => {
  const preload = path.join(TMP, 'stream-writer.js');
  fs.writeFileSync(preload, [
    "'use strict';",
    'setImmediate(() => {',
    '  process.exitCode = 3;',
    "  const chunk = `${'x'.repeat(64 * 1024)}\\n`;",
    '  for (let i = 0; i < 64; i += 1) process.stdout.write(chunk);',
    '});',
    ''
  ].join('\n'));
  assertQuietEnd(await runAndCloseAfterFirstChunk(['--version'], { preload }), 3);
});

test('a stdout error other than a closed reader still fails loudly', () => {
  // A read-only descriptor as stdout: every write fails with EBADF, not EPIPE.
  const file = path.join(TMP, 'read-only-stdout.txt');
  fs.writeFileSync(file, '');
  const fd = fs.openSync(file, 'r');
  let run;
  try {
    run = spawnSync(process.execPath, [BIN, '--version'], { cwd: TMP, env: ENV, stdio: ['ignore', fd, 'pipe'], encoding: 'utf8' });
  } finally {
    fs.closeSync(fd);
  }
  assert.notEqual(run.status, 0, 'the failed write fails the process');
  assert.match(run.stderr, /EBADF|EPERM|EACCES/, run.stderr);
});
