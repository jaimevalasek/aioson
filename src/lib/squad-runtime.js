'use strict';

/**
 * Squad runtime bundle — what an application (the driver) sends to a model.
 *
 * A squad package is authored for people and for the @squad agent: executor
 * files carry frontmatter, identity comments and markers the application fills
 * at call time. Applications that run a squad were loading those files raw, so
 * metadata travelled on every call, a misspelled `{{marker}}` reached the
 * customer as literal text, the declared `modelTier` reached no model choice
 * and nobody knew what one call cost.
 *
 * This module compiles the package into one deterministic bundle the driver
 * loads instead: clean system prompts, the markers each one uses, the resolved
 * model tier and the size of the static prefix. The same pass is the lint
 * `squad:validate` runs, so what the bundle would refuse is reported before an
 * application reads it. Nothing here calls a model.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isContainedPath } = require('../squad/path-containment');
const { loadSquadManifest } = require('./squad-executor-lint');

const BUNDLE_SCHEMA = 'aioson.squad-runtime/1';
const BYTES_PER_TOKEN = 4;
// Providers cache a prompt prefix only above a minimum length that varies by
// model; 1024 tokens is the most common floor. What can be cached is the text
// that is identical between calls — everything before the first marker.
const DEFAULT_CACHE_FLOOR_TOKENS = 1024;
const MODEL_TIERS = ['powerful', 'balanced', 'fast'];
const NON_PROMPT_TYPES = new Set(['worker', 'human-gate', 'research', 'skill']);
const AUDIENCES = ['customer', 'operator', 'system'];

// `{{NAME}}` filled by the driver. `{{ENV:NAME}}` belongs to webhook URLs.
const MARKER_PATTERN = /\{\{\s*([\p{L}_][\p{L}\p{N}_.-]*)\s*\}\}/gu;
const FIRST_MARKER = new RegExp(MARKER_PATTERN.source, 'u');
// A model correcting itself mid-sentence while it wrote the prompt.
const RESIDUE_PATTERNS = [/(?:\.\.\.|…)\s*(?:ops|oops|opa)\b/i, /\b(?:ops|oops),\s/i];
// A customer-facing prompt that never mentions a person to hand the chat to.
const HANDOFF_PATTERN = /\b(?:human|escal|transf|encaminh|repass|hand-?off|hand off)/i;

// A skill is compiled into the prompt an application sends: only prose travels.
const SKILL_EXTENSION = /\.(?:md|markdown|txt)$/i;

function relPosix(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/**
 * A manifest path, read the same way on every OS: squads scaffolded on Windows
 * carry `.aioson\squads/<slug>/...`, which Linux would read as one file name.
 */
function manifestPath(root, rel) {
  return path.resolve(root, String(rel).replace(/\\/g, '/'));
}

function realPath(file) {
  try { return fs.realpathSync(file); } catch { return null; }
}

/** The nearest existing ancestor of `file`, resolved through links. */
function realAncestor(file) {
  let current = file;
  for (;;) {
    const real = realPath(current);
    if (real) return path.join(real, path.relative(current, file));
    const parent = path.dirname(current);
    if (parent === current) return file;
    current = parent;
  }
}

/** True when `file` stays inside `base`, by name and through any link on the way. */
function staysInside(base, file) {
  return isContainedPath(base, file) && isContainedPath(realPath(base) || base, realAncestor(file));
}

/** Reads a manifest-named file inside `base`: `{ file, text }`, or `{ file, problem }`. */
function readInside(root, base, rel) {
  const file = manifestPath(root, rel);
  if (!staysInside(base, file)) return { file, problem: 'outside' };
  const text = readText(file);
  return text === null ? { file, problem: 'unreadable' } : { file, text };
}

const BYTE_ORDER_MARK = 0xFEFF;

function stripBom(text) {
  return text.charCodeAt(0) === BYTE_ORDER_MARK ? text.slice(1) : text;
}

/** Authoring metadata out, prompt in: frontmatter, HTML comments, stray blank runs. */
function cleanPrompt(text) {
  return stripBom(String(text || ''))
    .replace(/\r\n?/g, '\n')
    .replace(/^---\n[\s\S]*?\n---\n?/, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function markersIn(text) {
  const found = new Set();
  for (const match of String(text || '').matchAll(MARKER_PATTERN)) found.add(match[1]);
  return [...found].sort();
}

function residueSample(text) {
  for (const line of String(text || '').split('\n')) {
    if (RESIDUE_PATTERNS.some((pattern) => pattern.test(line))) return line.trim().slice(0, 120);
  }
  return null;
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim()) : null;
}

function readDriver(manifest) {
  const raw = manifest && manifest.driver;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return {
    variables: stringList(raw.variables),
    bundle: typeof raw.bundle === 'string' && raw.bundle.trim() ? raw.bundle.trim() : null,
    agents: Array.isArray(raw.agents) ? raw.agents.filter((entry) => entry && typeof entry === 'object') : []
  };
}

function isPromptExecutor(executor) {
  return Boolean(executor && executor.file && /\.md$/i.test(executor.file)
    && executor.usesLLM !== false && !NON_PROMPT_TYPES.has(executor.type));
}

/** Which executors an application runs: the declared ones, else every LLM prompt. */
function resolveRuntimeEntries(manifest, driver) {
  const executors = Array.isArray(manifest?.executors) ? manifest.executors : [];
  const bySlug = new Map(executors.map((executor) => [executor.slug, executor]));
  if (driver && driver.agents.length > 0) {
    return driver.agents.map((entry) => ({ entry, executor: bySlug.get(entry.executor) || null }));
  }
  return executors.filter(isPromptExecutor).map((executor) => ({ entry: { executor: executor.slug }, executor }));
}

/** The runtime id an application asks for: the declared one, trimmed, else the executor slug. */
function runtimeId(entry) {
  return typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : entry.executor;
}

const SKILL_PROBLEMS = {
  extension: 'is not a .md, .markdown or .txt file — only prose is compiled into a prompt',
  outside: 'resolves outside the squad folder — only the package\'s own files are compiled into a prompt',
  unreadable: 'is missing or unreadable — the bundle would ship the prompt without it'
};

/** Skill text a runtime agent declares; a declared skill file that cannot be compiled is an issue. */
function readSkills(ctx, id, executor) {
  const declared = Array.isArray(ctx.manifest?.skills) ? ctx.manifest.skills : [];
  const out = [];
  for (const slug of stringList(executor.skills) || []) {
    const skill = declared.find((item) => item && item.slug === slug && typeof item.file === 'string' && item.file.trim());
    if (!skill) continue;
    const read = SKILL_EXTENSION.test(skill.file.trim()) ? readInside(ctx.root, ctx.squadDir, skill.file.trim()) : { problem: 'extension' };
    if (read.problem) ctx.issues.push(`Runtime agent "${id}" uses skill "${slug}" whose file ${skill.file} ${SKILL_PROBLEMS[read.problem]}`);
    else out.push({ slug, text: cleanPrompt(read.text) });
  }
  return out;
}

/** The executor's prompt text, or null with the reason recorded as an issue. */
function readExecutorPrompt(ctx, id, executor) {
  const read = readInside(ctx.root, ctx.root, executor.file);
  if (!read.problem) return read;
  ctx.issues.push(read.problem === 'outside'
    ? `Runtime agent "${id}" reads its prompt from ${executor.file}, which resolves outside the project — refused`
    : `Runtime agent "${id}" has no readable prompt at ${executor.file} — the bundle would ship without this agent`);
  return null;
}

function compileAgent(ctx, { entry, executor, id }) {
  const prompt = readExecutorPrompt(ctx, id, executor);
  if (!prompt) return null;
  const { root, cacheFloor } = ctx;
  const { file, text: raw } = prompt;
  const system = cleanPrompt(raw);
  const skills = readSkills(ctx, id, executor);
  const full = [system, ...skills.map((skill) => skill.text)].join('\n');
  const bytes = Buffer.byteLength(system, 'utf8') + skills.reduce((sum, skill) => sum + Buffer.byteLength(skill.text, 'utf8'), 0);
  const estimatedTokens = Math.round(bytes / BYTES_PER_TOKEN);
  // A provider caches the prefix that is identical between calls: the text before the first marker.
  const first = FIRST_MARKER.exec(full);
  const stablePrefixTokens = first ? Math.round(Buffer.byteLength(full.slice(0, first.index), 'utf8') / BYTES_PER_TOKEN) : estimatedTokens;
  const declaredTier = MODEL_TIERS.includes(entry.modelTier) ? entry.modelTier
    : MODEL_TIERS.includes(executor.modelTier) ? executor.modelTier : null;
  return {
    id,
    executor: executor.slug,
    title: executor.title || executor.slug,
    audience: AUDIENCES.includes(entry.audience) ? entry.audience : null,
    modelTier: declaredTier || 'balanced',
    tierDeclared: Boolean(declaredTier),
    variables: markersIn(full),
    bytes,
    estimatedTokens,
    stablePrefixTokens,
    firstMarker: first ? first[1] : null,
    cacheable: stablePrefixTokens >= cacheFloor,
    system,
    skills,
    source: relPosix(root, file),
    hadMetadata: /^---\r?\n/.test(stripBom(raw)) || raw.includes('<!--')
  };
}

function hashBundle(bundle) {
  const { hash: _hash, ...rest } = bundle;
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

function serializeBundle(bundle) {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

function isDirectory(file) {
  try { return fs.statSync(file).isDirectory(); } catch { return false; }
}

/**
 * Where the bundle is written: a .json file in the squad's runtime/ folder. A
 * driver.bundle anywhere else would let a compile overwrite a project file
 * (package.json, the manifest itself) — it is refused as an issue instead.
 */
function bundlePathFor(root, slug, driver, issues) {
  const runtimeDir = path.join(root, '.aioson', 'squads', slug, 'runtime');
  if (!driver || !driver.bundle) return path.join(runtimeDir, 'bundle.json');
  const file = manifestPath(root, driver.bundle);
  if (!/\.json$/i.test(file) || !staysInside(runtimeDir, file) || file === runtimeDir) {
    issues.push(`driver.bundle "${driver.bundle}" is refused: the bundle is written only as a .json file inside .aioson/squads/${slug}/runtime/, never over a project file or the manifest`);
    return null;
  }
  if (isDirectory(file)) {
    issues.push(`driver.bundle "${driver.bundle}" names a folder, not a file`);
    return null;
  }
  return file;
}

function lintEntries(entries, issues) {
  const seen = new Set();
  const usable = [];
  for (const item of entries) {
    const slug = item.entry.executor;
    if (!item.executor) {
      issues.push(`driver.agents names executor "${slug}" which the manifest does not declare`);
      continue;
    }
    if (!isPromptExecutor(item.executor)) {
      issues.push(`driver.agents names executor "${slug}" which has no prompt an application can send (type "${item.executor.type || 'agent'}", usesLLM ${item.executor.usesLLM !== false})`);
      continue;
    }
    const id = runtimeId(item.entry);
    if (seen.has(id)) {
      issues.push(`driver.agents repeats the runtime id "${id}" — the application could not tell the two prompts apart`);
      continue;
    }
    seen.add(id);
    usable.push({ ...item, id });
  }
  return usable;
}

function lintMarkers(agents, entries, driver, issues, warnings) {
  const used = new Set(agents.flatMap((agent) => agent.variables));
  if (used.size === 0 && !(driver && driver.variables)) return 0;
  if (!driver || !driver.variables) {
    const sample = [...used].slice(0, 3).map((name) => `{{${name}}}`).join(', ');
    warnings.push(`${agents.filter((agent) => agent.variables.length > 0).length} executor prompt(s) carry markers an application fills (${sample}) but the manifest declares no driver.variables — declare them so a misspelled marker is refused instead of reaching the reader as literal text`);
    return 0;
  }
  let undeclared = 0;
  const declared = new Set(driver.variables);
  const entryById = new Map(entries.map((item) => [item.id, item.entry]));
  for (const agent of agents) {
    const own = new Set(stringList(entryById.get(agent.id)?.variables) || []);
    for (const name of agent.variables) {
      if (declared.has(name) || own.has(name)) continue;
      undeclared++;
      issues.push(`Runtime agent "${agent.id}" uses {{${name}}} at ${agent.source}, which driver.variables does not declare — an unfilled marker reaches the reader as literal text`);
    }
  }
  for (const name of driver.variables) {
    if (!used.has(name)) warnings.push(`driver.variables declares "${name}" but no runtime prompt uses it`);
  }
  return undeclared;
}

function lintPrompts(agents, declared, cacheFloor, warnings) {
  for (const agent of agents) {
    const sample = residueSample(agent.system);
    if (sample) warnings.push(`Runtime agent "${agent.id}" carries a self-correction left over from authoring at ${agent.source}: "${sample}" — the model reads it as an instruction`);
    if (!declared) continue;
    if (agent.audience === 'customer' && !HANDOFF_PATTERN.test(agent.system)) {
      warnings.push(`Runtime agent "${agent.id}" talks to customers but its prompt names no hand-off to a person — say when the conversation leaves the model and who receives it`);
    }
    if (!agent.tierDeclared) {
      warnings.push(`Runtime agent "${agent.id}" declares no modelTier — the application cannot route it to a cheaper or stronger model; "balanced" is assumed`);
    }
    // A short prompt is cheap and needs no advice; a long one whose first
    // marker sits early pays its whole length on every call.
    if (agent.estimatedTokens >= cacheFloor && !agent.cacheable) {
      warnings.push(`Runtime agent "${agent.id}" sends ~${agent.estimatedTokens} tokens but its first marker {{${agent.firstMarker}}} sits ~${agent.stablePrefixTokens} tokens in: a provider caches only the unchanged prefix, and that is below the ${cacheFloor}-token floor — move the values that change between calls to the end of the prompt`);
    }
  }
}

function bundleState(file, serialized) {
  if (!file) return 'absent';
  const current = readText(file);
  if (current === null) return 'absent';
  return current.replace(/\r\n?/g, '\n') === serialized ? 'current' : 'stale';
}

/**
 * Compile the bundle and report what it found.
 *
 * `issues` are provable from the files alone (unknown executor, undeclared
 * marker, a published bundle that no longer matches the package) and block
 * under `--strict`; `warnings` need judgment and stay advisory.
 */
function analyzeSquadRuntime({ targetDir, slug, manifest = null, cacheFloor = DEFAULT_CACHE_FLOOR_TOKENS } = {}) {
  const root = path.resolve(targetDir || '.');
  const issues = [];
  const warnings = [];
  const man = loadSquadManifest(root, slug, manifest);
  const driver = readDriver(man);
  const entries = lintEntries(resolveRuntimeEntries(man, driver), issues);
  const ctx = { root, squadDir: path.join(root, '.aioson', 'squads', slug), manifest: man, cacheFloor, issues };
  // An agent that cannot be compiled is an issue (recorded by compileAgent), never a silent drop.
  const agents = entries.map((item) => compileAgent(ctx, item)).filter(Boolean);
  const undeclared = lintMarkers(agents, entries, driver, issues, warnings);
  lintPrompts(agents, Boolean(driver), cacheFloor, warnings);

  const bundle = {
    schema: BUNDLE_SCHEMA,
    squad: slug,
    name: man?.name || slug,
    packageVersion: man?.packageVersion || null,
    variables: driver?.variables ? [...driver.variables].sort() : [],
    // Report-only fields stay out: the bundle depends on the package alone, never on a flag.
    agents: agents.map(({ source: _source, hadMetadata: _had, tierDeclared: _declared, cacheable: _cacheable, firstMarker: _first, ...agent }) => agent),
    totals: {
      agents: agents.length,
      bytes: agents.reduce((sum, agent) => sum + agent.bytes, 0),
      estimatedTokens: agents.reduce((sum, agent) => sum + agent.estimatedTokens, 0)
    }
  };
  bundle.hash = hashBundle(bundle);

  const file = bundlePathFor(root, slug, driver, issues);
  const state = bundleState(file, serializeBundle(bundle));
  // Reported apart from the prompt findings: `squad:runtime` repairs it by writing.
  let published = null;
  if (state === 'stale') {
    published = { level: 'issue', message: `Runtime bundle ${relPosix(root, file)} no longer matches the package — the application is serving older prompts; run \`aioson squad:runtime . --squad=${slug}\`` };
  } else if (state === 'absent' && driver) {
    published = { level: 'warning', message: `The manifest declares a driver but no runtime bundle exists — run \`aioson squad:runtime . --squad=${slug}\` so the application loads the compiled prompts instead of the authoring files` };
  }

  return {
    issues,
    warnings,
    published,
    agents,
    bundle,
    bundleFile: file,
    metrics: {
      declared: Boolean(driver),
      agents: agents.length,
      estimatedTokens: bundle.totals.estimatedTokens,
      withMetadata: agents.filter((agent) => agent.hadMetadata).length,
      belowCacheFloor: agents.filter((agent) => !agent.cacheable).length,
      undeclaredVariables: undeclared,
      cacheFloorTokens: cacheFloor,
      bundle: state
    }
  };
}

module.exports = {
  DEFAULT_CACHE_FLOOR_TOKENS,
  analyzeSquadRuntime,
  cleanPrompt,
  markersIn,
  serializeBundle
};
