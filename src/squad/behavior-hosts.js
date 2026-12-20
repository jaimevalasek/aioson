'use strict';

/**
 * One isolated model call through a host CLI — the agent's prompt and the
 * person's message.
 *
 * A behaviour case measures the prompt an application sends. The coding CLI
 * that answers it must therefore bring nothing of the person who runs it: no
 * tools, MCP servers, settings, hooks, skills, memory, personal or project
 * instructions, in an empty folder. This is the opposite of a lane worker
 * (src/agent-execution), which needs all of that and runs in the project.
 *
 * What remains and cannot be turned off, observed against a local provider:
 * Claude Code adds a line naming itself and a note with the folder, system and
 * date; OpenCode adds the model, folder and date, and keeps the conversation in
 * its own history; Codex sends the prompt twice.
 *
 * The hosts here can replace their own system prompt and drop their tools.
 * Antigravity can do neither from the command line, so a session running in it
 * measures through another installed host.
 */

const { spawn } = require('node:child_process');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { resolveExecutable } = require('../agent-execution/executable-resolver');
const { laneEnv, redact, terminateChildTree } = require('../agent-execution/adapters/base');
const { resolveChatIdentity } = require('../lib/chat-session');
const { normalizeCall } = require('../lib/squad-usage');

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,199}$/;
const CALL_TIMEOUT_MS = 180000;
const CATALOG_TIMEOUT_MS = 30000;
const MAX_OUTPUT_CHARS = 16 * 1024 * 1024;
const EVAL_AGENT = 'squad-eval';
// Codex sends these from its home folder to the model on every call; no option turns them off.
const CODEX_PERSONAL_FILES = ['AGENTS.override.md', 'AGENTS.md'];

const CODEX_DISABLED = [
  'shell_tool', 'unified_exec', 'code_mode_host', 'multi_agent', 'view_image', 'apps', 'plugins', 'hooks', 'browser_use', 'computer_use',
  'image_generation', 'goals', 'tool_suggest', 'skill_search', 'sleep_tool', 'in_app_browser', 'memories'
];
const CODEX_CONFIG = [
  'web_search="disabled"', 'skills.include_instructions=false', 'tools.experimental_request_user_input={enabled=false}',
  'include_permissions_instructions=false', 'include_environment_context=false', 'include_apps_instructions=false',
  'include_collaboration_mode_instructions=false', 'project_doc_max_bytes=0'
];

function jsonLines(text) {
  return String(text).split(/\r?\n/).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

/** Runs one process to its end: bounded time and output, whole tree killed on timeout. */
function runProcess(resolved, args, { cwd, env, input = '', timeoutMs }) {
  return new Promise((done) => {
    const child = spawn(resolved.executable, [...resolved.prefixArgs, ...args], {
      cwd, env, shell: false, stdio: 'pipe', windowsHide: true, detached: process.platform !== 'win32'
    });
    const out = { code: null, stdout: '', stderr: '', timedOut: false, error: null };
    const timer = setTimeout(() => { out.timedOut = true; terminateChildTree(child, { force: true }); }, timeoutMs);
    const finish = (fields) => { clearTimeout(timer); done({ ...out, ...fields }); };
    child.stdout.setEncoding('utf8').on('data', (data) => { if (out.stdout.length < MAX_OUTPUT_CHARS) out.stdout += data; });
    child.stderr.setEncoding('utf8').on('data', (data) => { out.stderr = (out.stderr + data).slice(-4000); });
    child.stdin.on('error', () => { /* the host may exit before reading; its result explains why */ });
    child.on('error', (error) => finish({ error: error.message }));
    child.on('close', (code) => finish({ code }));
    child.stdin.end(input, 'utf8');
  });
}

/** The personal instructions file Codex would add to the prompt, or null. Only its existence is checked. */
async function codexPersonalFile(env) {
  const home = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.codex');
  for (const name of CODEX_PERSONAL_FILES) {
    const file = path.join(home, name);
    if (await fs.access(file).then(() => true, () => false)) return file;
  }
  return null;
}

/**
 * Codex keeps a script tool unless its model catalog says otherwise: the
 * installed catalog, with tools and own instructions out. A model the catalog
 * does not list would get Codex's own instructions instead of the prompt.
 */
async function isolatedCodexCatalog({ resolved, model, system, files, env }) {
  const result = await runProcess(resolved, ['debug', 'models'], { cwd: files, env, timeoutMs: CATALOG_TIMEOUT_MS });
  let models;
  try { models = JSON.parse(result.stdout).models; } catch { models = null; }
  if (!Array.isArray(models) || models.length === 0) return { error: 'codex did not list its models, so its own tools could not be removed' };
  if (!models.some((item) => item.slug === model)) {
    return { error: `codex does not list the model "${model}" and would answer with its own instructions instead of the prompt; listed: ${models.filter((item) => item.visibility !== 'hide').map((item) => item.slug).join(', ')}` };
  }
  const isolated = models.map(({ model_messages: _messages, apply_patch_tool_type: _patch, multi_agent_version: _agents, ...model }) => ({
    ...model, shell_type: 'disabled', tool_mode: 'direct', experimental_supported_tools: [], base_instructions: system, supports_search_tool: false,
    include_skills_usage_instructions: false, include_plugin_usage_instructions: false, include_apps_usage_instructions: false, input_modalities: ['text']
  }));
  const file = path.join(files, 'catalog.json');
  await fs.writeFile(file, JSON.stringify({ models: isolated }));
  return { file };
}

/** The options that leave Codex with the prompt and the message only (checked against `codex debug prompt-input`). */
async function codexIsolation(request) {
  const personal = await codexPersonalFile(request.env);
  if (personal) return { error: `codex adds ${personal} to every prompt and nothing turns it off; rename that file for the run, or use --host=claude or --host=opencode` };
  const catalog = await isolatedCodexCatalog(request);
  if (catalog.error) return catalog;
  const config = [...CODEX_CONFIG, `model_catalog_json=${JSON.stringify(catalog.file)}`];
  return { args: [...CODEX_DISABLED.flatMap((feature) => ['--disable', feature]), ...config.flatMap((value) => ['-c', value])] };
}

/**
 * OpenCode's configuration without the person's instructions: an empty config
 * home, with the model providers they declared. The login lives elsewhere.
 */
async function opencodeHome(files, env) {
  const home = path.join(env.XDG_CONFIG_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.config'), 'opencode');
  const own = await fs.readFile(path.join(home, 'opencode.json'), 'utf8').then((text) => JSON.parse(text), () => ({})).catch(() => ({}));
  const kept = Object.fromEntries(['provider', 'disabled_providers', 'enabled_providers'].filter((key) => own && own[key]).map((key) => [key, own[key]]));
  await fs.mkdir(path.join(files, 'config', 'opencode'), { recursive: true });
  return { kept, dir: path.join(files, 'config') };
}

function readClaude(stdout) {
  const result = jsonLines(stdout).filter((event) => event && event.type === 'result').at(-1);
  if (!result) return null;
  const models = Object.keys(result.modelUsage || {});
  return {
    text: result.is_error ? null : result.result,
    error: result.is_error ? String(result.result || result.subtype) : null,
    usage: normalizeCall({ ...result.usage, model: models[0] }),
    costUsd: Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null
  };
}

function readCodex(stdout) {
  const events = jsonLines(stdout);
  const message = events.filter((event) => event.type === 'item.completed' && event.item?.type === 'agent_message').at(-1);
  const usage = events.filter((event) => event.type === 'turn.completed').at(-1)?.usage;
  // Codex reports a lost connection as an error and goes on: only a turn that never completed failed.
  const failure = usage ? null : events.filter((event) => event.type === 'turn.failed' || event.type === 'error').at(-1);
  const cached = usage?.cached_input_tokens || 0;
  return {
    text: message ? message.item.text : null,
    error: failure ? String(failure.error?.message || failure.message || 'failed') : null,
    usage: usage ? normalizeCall({ input_tokens: Math.max(0, usage.input_tokens - cached), cache_read_tokens: cached, output_tokens: usage.output_tokens }) : null,
    costUsd: null
  };
}

function readOpencode(stdout) {
  const events = jsonLines(stdout);
  const texts = events.filter((event) => event.type === 'text' && typeof event.part?.text === 'string').map((event) => event.part.text);
  const finish = events.filter((event) => event.type === 'step_finish').at(-1)?.part;
  const failure = events.find((event) => event.type === 'error');
  const tokens = finish?.tokens;
  return {
    text: texts.length ? texts.join('') : null,
    error: failure ? String(failure.error?.message || failure.error?.data?.message || failure.error?.name || 'failed') : null,
    usage: tokens ? normalizeCall({
      input_tokens: tokens.input, output_tokens: (tokens.output || 0) + (tokens.reasoning || 0),
      cache_read_tokens: tokens.cache?.read, cache_write_tokens: tokens.cache?.write
    }) : null,
    costUsd: Number.isFinite(finish?.cost) && finish.cost > 0 ? finish.cost : null
  };
}

const HOSTS = {
  claude: {
    executable: 'claude',
    models: { fast: 'haiku', balanced: 'sonnet', powerful: 'opus' },
    read: readClaude,
    async prepare({ model, effort, system, files }) {
      const file = path.join(files, 'system.md');
      await fs.writeFile(file, system);
      return { args: [
        '--print', '--model', model, ...(effort ? ['--effort', effort] : []), '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
        '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json', '--system-prompt-file', file
      ] };
    }
  },
  codex: {
    executable: 'codex',
    models: null,
    read: readCodex,
    async prepare({ resolved, model, effort, system, work, files, env }) {
      const isolation = await codexIsolation({ resolved, model, system, files, env });
      if (isolation.error) return isolation;
      return { args: [
        'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'read-only', ...isolation.args,
        ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []), '--model', model, '--json', '--cd', work, '-'
      ] };
    }
  },
  opencode: {
    executable: 'opencode',
    models: null,
    read: readOpencode,
    // A variant per effort exists only for some models, so it is reported as not applied instead of guessed.
    ignoresEffort: true,
    async prepare({ model, system, files, env }) {
      const config = await opencodeHome(files, env);
      const agent = { mode: 'primary', prompt: system, tools: { '*': false }, permission: { '*': 'deny' } };
      // A private server: the shared one was started with another configuration.
      // The title is given so OpenCode does not call the model once more to name the conversation.
      return {
        args: ['run', '--standalone', '--title', EVAL_AGENT, '--agent', EVAL_AGENT, '--format', 'json', '--model', model],
        env: {
          XDG_CONFIG_HOME: config.dir, OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_DIR: undefined,
          OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
          OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config.kept, agent: { [EVAL_AGENT]: agent } })
        }
      };
    }
  }
};

const LOGIN = /not logged in|log ?in again|sign in again|unauthorized|\b401\b|authentication|invalid api key|token.{0,20}(?:revoked|expired)/i;
const LIMIT = /usage limit|hit your limit|limit reached|rate.?limit|quota|\b429\b/i;

function reasonOf(result, message) {
  if (result.error) return 'host_not_started';
  if (result.timedOut) return 'timeout';
  if (LOGIN.test(message)) return 'login_required';
  if (LIMIT.test(message)) return 'usage_limit';
  return 'host_failed';
}

function toReply(host, model, result, ms) {
  const read = HOSTS[host].read(result.stdout) || { text: null, error: null, usage: null, costUsd: null };
  // A host that failed after some text gave a piece of a reply, not a reply.
  const isComplete = !read.error && !result.timedOut && result.code === 0;
  if (isComplete && typeof read.text === 'string' && read.text.trim()) {
    return { ok: true, text: read.text, usage: read.usage, costUsd: read.costUsd, model: read.usage?.model || model, ms };
  }
  const message = read.error || result.error || result.stderr.trim() || 'the model returned no text';
  return { ok: false, reason: reasonOf(result, message), error: redact(message).slice(0, 400), ms };
}

/** One answer of `model` to `user` under `system`, through an isolated `host`. */
async function callModel({ host, model, effort = null, system, user, timeoutMs = CALL_TIMEOUT_MS, env = process.env }) {
  const adapter = HOSTS[host];
  let resolved;
  try { resolved = await resolveExecutable(adapter.executable, { env }); } catch (error) { return { ok: false, reason: 'host_not_installed', error: error.message }; }
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aioson-behavior-'));
  const [work, files] = [path.join(root, 'work'), path.join(root, 'files')];
  try {
    await Promise.all([fs.mkdir(work), fs.mkdir(files)]);
    const base = laneEnv(env);
    const prepared = await adapter.prepare({ resolved, model, effort, system, work, files, env: base });
    if (prepared.error) return { ok: false, reason: 'isolation_unavailable', error: prepared.error };
    const started = Date.now();
    const result = await runProcess(resolved, prepared.args, { cwd: work, env: { ...base, ...prepared.env }, input: user, timeoutMs });
    return toReply(host, model, result, Date.now() - started);
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => { /* a temp folder the OS clears */ });
  }
}

/** The resolver only searches PATH on Windows; elsewhere the spawn does, too late to choose another host. */
async function isInstalled(host, env) {
  const name = HOSTS[host].executable;
  if (process.platform === 'win32') return resolveExecutable(name, { env }).then(() => true, () => false);
  const folders = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const found = await Promise.all(folders.map((folder) => fs.access(path.join(folder, name), constants.X_OK).then(() => true, () => false)));
  return found.includes(true);
}

/** The host asked for, else the one this session runs in, else the first installed. */
async function chooseHost(requested, env = process.env) {
  const usable = async (host) => await isInstalled(host, env) && !(host === 'codex' && await codexPersonalFile(env));
  if (requested) return Object.hasOwn(HOSTS, requested) ? requested : null;
  const current = (resolveChatIdentity(env)?.hosts || []).filter((host) => Object.hasOwn(HOSTS, host)).at(-1);
  for (const host of [...(current ? [current] : []), ...Object.keys(HOSTS)]) if (await usable(host)) return host;
  return null;
}

/** `fast=haiku,balanced=sonnet` as an object; null when a pair cannot be read. */
function parseModels(value) {
  const pairs = String(value || '').split(',').map((item) => item.trim()).filter(Boolean).map((item) => item.split(/=(.*)/s).map((part) => part.trim()));
  if (pairs.some(([tier, model]) => !['fast', 'balanced', 'powerful'].includes(tier) || !MODEL_ID.test(model || ''))) return null;
  return Object.fromEntries(pairs.map(([tier, model]) => [tier, model]));
}

module.exports = { HOSTS, callModel, chooseHost, parseModels, readClaude, readCodex, readOpencode };
