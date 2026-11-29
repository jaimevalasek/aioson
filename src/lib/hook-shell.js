'use strict';

/**
 * How a harness's shell runs one hook line, measured before AIOSON relies on
 * it. agy runs every hook line with `cmd /s /c "<line>"` on Windows — without
 * `/d`, so cmd.exe's AutoRun (HKCU/HKLM `Software\Microsoft\Command
 * Processor\AutoRun`) runs before each one — and `sh -c` elsewhere. A
 * PreToolUse answer that is not JSON (`Active code page: 65001` from a
 * `chcp 65001` AutoRun) makes agy fail the tool call itself (measured live:
 * every read_file and run_command), and nothing written inside the line can
 * silence what cmd prints before the line runs. So the installer runs the
 * line once, the way agy will, and installs it only when its pass answer is
 * empty; `doctor` reads the AutoRun value (read-only) to say why.
 */

const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const PROBE_TIMEOUT_MS = 10000;

/** A PreToolUse payload agy would send for a read the read guard lets through. */
function passPayload(dir = os.tmpdir()) {
  return JSON.stringify({
    hookEventName: 'PreToolUse',
    conversationId: 'aioson-install-probe',
    cwd: dir,
    workspacePaths: [dir],
    toolCall: { id: 'aioson-install-probe', name: 'read_file', args: { Path: path.join(dir, 'aioson-hook-probe.txt') } }
  });
}

/**
 * Runs `command` as agy's shell does, with `payload` on stdin. Resolves to
 * `{ clean, stdout, code, timedOut, ms }`; `clean` is an empty stdout within
 * the timeout — the only pass answer agy accepts from a PreToolUse.
 */
function probeHookLine(command, { payload = passPayload(), cwd = os.tmpdir(), timeoutMs = PROBE_TIMEOUT_MS, platform = process.platform, env = process.env } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = platform === 'win32'
        ? spawn(env.ComSpec || process.env.ComSpec || 'cmd.exe', ['/s', '/c', `"${command}"`], { cwd, env, windowsHide: true, windowsVerbatimArguments: true, stdio: ['pipe', 'pipe', 'ignore'] })
        : spawn('/bin/sh', ['-c', command], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch (error) {
      resolve({ clean: false, stdout: '', code: null, timedOut: false, ms: 0, error: error.message });
      return;
    }
    let stdout = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* already gone */ }
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ clean: false, stdout, code: null, timedOut, ms: Date.now() - started, error: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ clean: !timedOut && stdout.length === 0, stdout, code, timedOut, ms: Date.now() - started });
    });
    child.stdin.on('error', () => {});
    try { child.stdin.end(payload); } catch { /* the line exited before reading */ }
  });
}

const AUTORUN_KEYS = {
  HKCU: 'HKCU\\Software\\Microsoft\\Command Processor',
  HKLM: 'HKLM\\Software\\Microsoft\\Command Processor'
};

/** The AutoRun value in `reg query … /v AutoRun` output, or null. */
function parseRegAutoRun(output) {
  const match = /^\s*AutoRun\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/im.exec(String(output || ''));
  return match && match[1] ? match[1] : null;
}

/** cmd.exe's AutoRun for one scope (`HKCU`, `HKLM`), read with `reg query`; null when unset or unreadable. */
function readCmdAutoRun(scope) {
  if (process.platform !== 'win32' || !AUTORUN_KEYS[scope]) return null;
  try {
    const result = spawnSync('reg', ['query', AUTORUN_KEYS[scope], '/v', 'AutoRun'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    return result.status === 0 ? parseRegAutoRun(result.stdout) : null;
  } catch {
    return null;
  }
}

/** The AutoRun cmd.exe runs before every `cmd /c` line without `/d`: `{ scope, value }` (HKCU wins), or null. */
function cmdAutoRun({ platform = process.platform, readAutoRun = readCmdAutoRun } = {}) {
  if (platform !== 'win32') return null;
  for (const scope of ['HKCU', 'HKLM']) {
    const value = readAutoRun(scope);
    if (value) return { scope, value };
  }
  return null;
}

/** Whether agy's shared hooks file holds a named hook of AIOSON's (`aioson`, `aioson-read-guard`). */
async function aiosonHooksInAgy() {
  const { configPaths, readJsonForMerge } = require('./hook-settings-files');
  const read = await readJsonForMerge(configPaths().antigravity_shared);
  const data = read.data && typeof read.data === 'object' && !Array.isArray(read.data) ? read.data : {};
  return Boolean(data.aioson || data['aioson-read-guard']);
}

/**
 * The doctor advisory: an AutoRun is set while agy runs AIOSON's hooks. The
 * doctor only reads the value; whether it prints is what the install probe
 * measures. Codex's `.cmd` lines on Windows run through cmd too.
 */
async function cmdAutoRunChecks({ platform = process.platform, readAutoRun = readCmdAutoRun, aiosonHooksInAgy: hooked = aiosonHooksInAgy } = {}) {
  // The hooks file first: no `reg` process for a machine where agy runs none of AIOSON's hooks.
  if (platform !== 'win32' || !(await hooked().catch(() => false))) return [];
  const autorun = cmdAutoRun({ platform, readAutoRun });
  if (!autorun) return [];
  return [{
    id: 'hooks:cmd_autorun',
    severity: 'warning',
    key: 'doctor.cmd_autorun',
    params: { scope: autorun.scope, value: autorun.value },
    ok: false,
    hintKey: 'doctor.cmd_autorun_hint'
  }];
}

module.exports = {
  PROBE_TIMEOUT_MS,
  passPayload,
  probeHookLine,
  parseRegAutoRun,
  readCmdAutoRun,
  cmdAutoRun,
  aiosonHooksInAgy,
  cmdAutoRunChecks
};
