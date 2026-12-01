'use strict';

// The stdout side of "the reader went away" (cli-stdout-closed-early.test.js)
// left two holes. stderr: `logger.error` writes through a raw fd, so a stderr
// whose reader is gone (`aioson … 2>&1 | head -1`) threw EPIPE out of the
// command and the process died mid-work. Exit codes: the 'dashboard moved'
// and 'unknown agent' answers set their exit code after printing, so a stdout
// closed under their JSON ended the process with 0, as if they had succeeded.
//
// Each run blocks in a preloaded barrier until the test has closed the pipe,
// so the CLI always writes into a pipe that is already gone — no timing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'aioson-stderr-closed-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME);
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const BIN = path.join(__dirname, '..', 'bin', 'aioson.js');
const ENV = { ...process.env, HOME, USERPROFILE: HOME, AIOSON_OPERATOR_ID: 'stderr-closed-bot', AIOSON_OPERATOR_MEMORY: 'false' };

// Waits for one byte on stdin: the test sends it once the pipe is closed.
const BARRIER = path.join(TMP, 'barrier.js');
fs.writeFileSync(BARRIER, [
  "'use strict';",
  "const fs = require('fs');",
  'const one = Buffer.alloc(1);',
  'for (;;) {',
  '  try { fs.readSync(0, one, 0, 1, null); break; } catch (error) { if (error.code !== "EAGAIN") throw error; }',
  '}',
  ''
].join('\n'));

// Runs the CLI with `which` ('stdout' | 'stderr') closed before it writes a byte.
function runWithClosedPipe(args, which, { preload } = {}) {
  return new Promise((resolve, reject) => {
    const argv = ['--require', BARRIER, ...(preload ? ['--require', preload] : []), BIN, ...args];
    const child = spawn(process.execPath, argv, { cwd: TMP, env: ENV, stdio: ['pipe', 'pipe', 'pipe'] });
    const open = which === 'stdout' ? child.stderr : child.stdout;
    let output = '';
    open.on('data', (data) => { output += data; });
    child[which].on('close', () => child.stdin.end('x'));
    child[which].destroy();
    child.on('error', reject);
    child.on('close', (status, signal) => resolve({ status, signal, output }));
  });
}

test('a closed stderr drops the message and the command finishes: an unknown command still prints its help and exits 1', async () => {
  const run = await runWithClosedPipe(['no-such-command-here'], 'stderr');
  assert.equal(run.signal, null);
  assert.equal(run.status, 1);
  assert.match(run.output, /aioson/i, 'the help after the error line still reached stdout');
});

test('a stream write to a closed stderr ends quietly with the command\'s own exit code', async () => {
  const preload = path.join(TMP, 'stderr-stream-writer.js');
  fs.writeFileSync(preload, [
    "'use strict';",
    "const chunk = `${'x'.repeat(64 * 1024)}\\n`;",
    'for (let i = 0; i < 8; i += 1) process.stderr.write(chunk);',
    ''
  ].join('\n'));
  const run = await runWithClosedPipe(['--version'], 'stderr', { preload });
  assert.equal(run.signal, null);
  assert.equal(run.status, 0, run.output);
  assert.match(run.output, /\d+\.\d+\.\d+/, 'the version still reached stdout');
});

test('dashboard:init --json under a closed stdout still exits 1', async () => {
  const run = await runWithClosedPipe(['dashboard:init', '--json'], 'stdout');
  assert.equal(run.signal, null);
  assert.equal(run.status, 1, run.output);
  assert.doesNotMatch(run.output, /EPIPE|\n\s+at /, run.output);
});

test('agent:help for an unknown agent --json under a closed stdout still exits 1', async () => {
  const run = await runWithClosedPipe(['agent:help', 'no-such-agent', '--json'], 'stdout');
  assert.equal(run.signal, null);
  assert.equal(run.status, 1, run.output);
  assert.doesNotMatch(run.output, /EPIPE|\n\s+at /, run.output);
});
