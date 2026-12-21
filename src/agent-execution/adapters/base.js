'use strict';

const { spawn } = require('node:child_process');
const { capabilities, requiredCapability } = require('../capabilities');
const { resolveExecutable } = require('../executable-resolver');
const { resolveSandboxArgs } = require('../../lib/tool-capabilities');
const { resolveHookTrustArgs } = require('../../lib/hook-trust');
const { createUsageCollector } = require('../execution-usage');
const { resolveChatIdentity } = require('../../lib/chat-session');
const { validateFeatureSlug } = require('../../verification/path-policy');
const { usageLimitAtExit } = require('../usage-limit');

const STDOUT_TAIL_CHARS = 16000;

function redact(text) {
  return String(text || '').replace(
    /(authorization\s*[:=]\s*(?:bearer\s+)?|api[_-]?key\s*[:=]\s*|token\s*[:=]\s*|password\s*[:=]\s*)[^\s,;]+/gi,
    '$1[REDACTED]'
  );
}

function normalizeError(error) {
  const text = String(error?.message || error || '').toLowerCase();
  if (/unexpected argument|invalid (?:argument|option)|unknown option/.test(text)) return 'invalid_arguments';
  if (/capacity|overloaded|rate limit|too many requests|quota|insufficient (?:credit|fund)|payment required|billing/.test(text)) return 'capacity';
  // A login that ended comes first: the host still prints lines about the model
  // it could not reach, and "invalid model" sent the reader to the wrong fix.
  if (/unauthorized|authentication failed|not authenticated|not logged in|forbidden|(?:refresh|access) token (?:was|has been|is|could not be) (?:revoked|expired|invalid|refreshed)|please (?:log|sign) in|sign in again|log ?in again|invalid api key/.test(text)) return 'auth';
  if (/model.*invalid|unknown model/.test(text)) return 'invalid_model';
  if (/connection|network|econnreset|enotfound|socket hang up|service unavailable|bad gateway|gateway timeout/.test(text)) return 'connection';
  if (/timeout|timed out/.test(text)) return 'timeout';
  return 'crash';
}

// A lane worker is a session of its own. The live session of the process that
// spawned it (an orchestrator run from inside a `live:start` session) must not
// reach the worker's hooks: hooks:emit would record the lane's edits and
// failures as the parent session's, and the parent's checkpoint after a
// compaction would speak for work it never did. Unsetting the variables is not
// enough — without them resolveLauncherLiveSession falls back to "the single
// open launched session of this project", the parent's — so the lane carries
// the value that names no session (`none`, src/commands/live.js) under the name
// Codex passes on (it strips names holding KEY): its hooks open their own.
//
// The worker still does that session's work. AIOSON_PARENT_SESSION names it —
// the live session key, or `chat:<key>` for the host chat the engine runs in —
// and AIOSON_FEATURE the feature dispatched: the worker's start-of-conversation
// notice leaves that session out of the "other sessions working here", and its
// `feature:current` answers the dispatched feature (src/lib/open-fronts.js,
// src/commands/feature-current.js). A worker spawned by a worker passes its
// own parent on. Neither name holds KEY, so Codex passes both.
function laneEnv(base = process.env, { feature = null } = {}) {
  const env = { ...base };
  const live = String(base.AIOSON_LIVE_SESSION_KEY || base.AIOSON_LIVE_SESSION || '').trim();
  const chat = resolveChatIdentity(base);
  const parent = live && live !== 'none' ? live : (base.AIOSON_PARENT_SESSION || (chat ? `chat:${chat.key}` : null));
  delete env.AIOSON_LIVE_SESSION_KEY;
  env.AIOSON_LIVE_SESSION = 'none';
  if (parent) env.AIOSON_PARENT_SESSION = String(parent);
  else delete env.AIOSON_PARENT_SESSION;
  const slug = feature ? validateFeatureSlug(String(feature)) : null;
  if (slug && slug.ok) env.AIOSON_FEATURE = slug.feature_slug;
  else delete env.AIOSON_FEATURE;
  return env;
}

function terminateChildTree(child, { force = false } = {}) {
  if (!child?.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn(
      'taskkill',
      ['/pid', String(child.pid), '/T', ...(force ? ['/F'] : [])],
      {
        shell: false,
        stdio: 'ignore',
        windowsHide: true
      }
    );
    killer.on('error', () => {
      try { child.kill(); } catch {}
    });
    killer.unref();
    return;
  }
  try {
    process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    try { child.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch {}
  }
}

// The end of the worker's stdout. A host that streams its events says there,
// not on stderr, why it stopped; nothing else reads this.
function outputTail(limit = STDOUT_TAIL_CHARS) {
  let text = '';
  return {
    push(data) {
      text += data;
      if (text.length > limit * 2) text = text.slice(-limit);
    },
    text: () => text.slice(-limit)
  };
}

// The result of a worker process that ended by itself. A host that stopped on
// its usage limit is unavailable capacity that says when it returns, whatever
// stream or exit code it used to say so: read as a crash, the stop spent a
// correction round on work that only had to wait.
function exitResult({ code, timedOut, stderr, stdout, resolver_source }) {
  const limit = timedOut ? null : usageLimitAtExit({ code, stdout, stderr });
  const notice = limit ? { usage_limit: { resets_at: limit.resets_at, source: limit.source, notice: redact(limit.line) } } : {};
  if (code === 0 && !timedOut) return { ok: true, code, ...notice, resolver_source };
  return {
    ok: false,
    code,
    reason: timedOut ? 'timeout' : (limit ? 'capacity' : normalizeError(stderr)),
    error: limit ? redact(limit.line) : redact(stderr).slice(0, 1000),
    ...notice,
    resolver_source
  };
}

function createAdapter(host, buildArgs) {
  return {
    host,

    probe() {
      return capabilities(host);
    },

    build(input) {
      const cap = this.probe();
      const required = requiredCapability(input.mode);
      if (required && !cap[required]) {
        return { ok: false, reason: 'unsupported_capability', capability: required, host };
      }
      if (input.reasoning_effort && !cap.reasoning_effort) {
        return {
          ok: false,
          reason: 'unsupported_reasoning_effort',
          capability: 'reasoning_effort',
          host
        };
      }
      if (input.writable_roots?.length && !cap.additional_workspaces) {
        return {
          ok: false,
          reason: 'host_capability_missing',
          capability: 'additional_workspaces',
          host
        };
      }
      // The sandbox translation is the registry's, not the adapter's: a mode
      // the host cannot honor is refused here, for every adapter alike.
      const sandbox = resolveSandboxArgs(host, input.sandbox_mode);
      if (!sandbox.ok) {
        return {
          ok: false,
          reason: sandbox.reason,
          sandbox_mode: sandbox.sandbox_mode || null,
          host,
          error: sandbox.message || null
        };
      }
      const command = buildArgs({ ...input, sandbox_args: sandbox.args });
      const args = Array.isArray(command) ? command : command.args;
      const stdin = Array.isArray(command) ? false : command.stdin;
      return {
        ok: true,
        executable: cap.executable,
        args,
        // Most adapters use `true` to stream the raw prompt. Structured-input
        // harnesses may provide the exact bounded payload while still keeping
        // prompts out of argv (and therefore outside Windows' argv limit).
        stdin: typeof stdin === 'string' ? stdin : Boolean(stdin),
        options: {
          cwd: input.cwd,
          shell: false,
          stdio: 'pipe',
          detached: process.platform !== 'win32',
          windowsHide: true
        }
      };
    },

    async execute(input) {
      const built = this.build(input);
      if (!built.ok) return built;
      if (input.signal?.aborted) {
        return {
          ok: false,
          reason: input.abortReason || 'aborted',
          error: 'execution aborted before spawn'
        };
      }

      let resolved;
      try {
        resolved = await resolveExecutable(built.executable, input.resolverOptions);
      } catch (error) {
        return {
          ok: false,
          reason: 'executable_not_found',
          error: redact(error.message)
        };
      }
      if (input.signal?.aborted) {
        return {
          ok: false,
          reason: input.abortReason || 'aborted',
          error: 'execution aborted before spawn'
        };
      }

      // The hooks AIOSON installed run in this unattended process only under
      // the host's hook-trust flag (src/lib/hook-trust.js): added here, at the
      // spawn, so build() stays the argv the tests and host:signature pin.
      const trust = await resolveHookTrustArgs(host, {
        unattended: true,
        existingArgs: built.args, cwd: input.cwd,
        probe: { command: resolved.executable, args: [...resolved.prefixArgs, '--help'] }
      });
      const trusted = trust.args.length > 0 ? this.build({ ...input, hook_trust_args: trust.args }) : null;
      const args = trusted && trusted.ok ? trusted.args : built.args;
      // The probe can take seconds: a lane aborted meanwhile is never spawned.
      if (input.signal?.aborted) {
        return {
          ok: false,
          reason: input.abortReason || 'aborted',
          error: 'execution aborted before spawn'
        };
      }

      return new Promise((resolve) => {
        const child = spawn(
          resolved.executable,
          [...resolved.prefixArgs, ...args],
          { ...built.options, env: laneEnv(built.options.env, { feature: (input.spawn_context && input.spawn_context.feature) || input.feature || null }) }
        );
        input.onSpawn?.(child.pid, new Date().toISOString());
        let stderr = '';
        const stdoutTail = outputTail();
        let timedOut = false;
        let aborted = false;
        let settled = false;
        let forceTimer = null;
        let structuredAbortReason = null;
        let contextWindow = input.context_window || null;
        const usage = input.captureUsage ? createUsageCollector(host, {
          onUpdate: value => input.onUsage?.(value),
          onEvent: event => {
            if (structuredAbortReason || typeof input.onStructuredEvent !== 'function') return;
            try { structuredAbortReason = input.onStructuredEvent(event) || null; } catch { structuredAbortReason = null; }
            if (structuredAbortReason) stopTree();
          },
          onContext: value => {
            input.onContext?.(value);
            if (value.context_window_tokens) contextWindow = { limit_tokens: value.context_window_tokens, source: 'harness' };
          }
        }) : null;

        const stopTree = () => {
          terminateChildTree(child);
          forceTimer = setTimeout(() => terminateChildTree(child, { force: true }), 1000);
          forceTimer.unref?.();
        };
        const onAbort = () => {
          aborted = true;
          stopTree();
        };
        input.signal?.addEventListener('abort', onAbort, { once: true });
        if (input.signal?.aborted) onAbort();

        child.stdout.on('data', (data) => { stdoutTail.push(data); usage?.push(data); input.onStdout?.(data); });
        child.stderr.on('data', (data) => {
          input.onStderr?.(data);
          stderr += data;
          if (stderr.length > 4000) stderr = stderr.slice(-4000);
        });
        // A harness can exit before consuming a large prompt (for example auth
        // failure). Its exit/stderr is authoritative; EPIPE must not kill the engine.
        child.stdin.on('error', () => {});
        if (typeof built.stdin === 'string') child.stdin.end(built.stdin);
        else if (built.stdin) child.stdin.end(String(input.prompt_text || ''));
        else child.stdin.end();

        const finish = (result) => {
          if (settled) return;
          settled = true;
          if (usage) result = { ...result, usage: usage.finish() };
          if (contextWindow) result = { ...result, context_window: contextWindow };
          if (!result.ok && result.usage) result.usage = { ...result.usage, complete: false };
          if (timer) clearTimeout(timer);
          if (forceTimer) clearTimeout(forceTimer);
          input.signal?.removeEventListener('abort', onAbort);
          child.stdout.destroy();
          child.stderr.destroy();
          input.onExit?.(result);
          resolve(result);
        };
        const timer = input.timeout
          ? setTimeout(() => {
              timedOut = true;
              stopTree();
            }, input.timeout)
          : null;
        timer?.unref?.();

        child.on('error', (error) => finish(aborted
          ? {
              ok: false,
              reason: input.abortReason || 'aborted',
              error: 'execution aborted'
            }
          : {
              ok: false,
              reason: normalizeError(error),
              error: redact(error.message)
            }));
        child.on('close', (code) => finish(aborted
          ? {
              ok: false,
              code,
              reason: input.abortReason || 'aborted',
              error: 'execution aborted',
              resolver_source: resolved.source
            }
          : structuredAbortReason
            ? { ok: false, code, reason: structuredAbortReason, error: `execution stopped after repeated structured activity: ${structuredAbortReason}`, resolver_source: resolved.source }
            : exitResult({ code, timedOut, stderr, stdout: stdoutTail.text(), resolver_source: resolved.source })));
      });
    }
  };
}

module.exports = {
  createAdapter,
  laneEnv,
  normalizeError,
  redact,
  terminateChildTree
};
