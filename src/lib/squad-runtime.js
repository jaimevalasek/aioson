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
const { loadSquadManifest, manifestPath } = require('./squad-executor-lint');
const { readersOfSquad } = require('./squad-driver-scan');
const { compileContract, compileTools, lintContracts } = require('./squad-runtime-contracts');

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
const PROMPT_EXTENSION = /\.md$/i;
// Folders a compile never writes into, whatever driver.bundle names.
const PROTECTED_FOLDERS = new Set(['.git', 'node_modules']);

function relPosix(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function readBytes(file) {
  try { return fs.readFileSync(file); } catch { return null; }
}

/** UTF-16 bytes that open with a byte-order mark, as text; null for any other bytes. */
function decodeUtf16(bytes) {
  if (bytes.length < 2 || bytes.length % 2 !== 0) return null;
  if (bytes[0] === 0xFF && bytes[1] === 0xFE) return bytes.toString('utf16le');
  if (bytes[0] === 0xFE && bytes[1] === 0xFF) return Buffer.from(bytes).swap16().toString('utf16le');
  return null;
}

/**
 * The text of a prose file, or null when its bytes are not text: a prompt made
 * of replacement characters would reach the model as it is.
 */
function decodeText(bytes) {
  let text = decodeUtf16(bytes);
  if (text === null) {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  }
  return text.includes('\u0000') ? null : text;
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

/**
 * True when `file` stays inside `base`, by name and through any link on the
 * way. Both sides are resolved the same way: a base that does not exist yet
 * still sits under the links of its ancestors.
 */
function staysInside(base, file) {
  return isContainedPath(base, file) && isContainedPath(realAncestor(base), realAncestor(file));
}

/**
 * Reads a manifest-named prose file: `{ file, text }`, or `{ file, problem }`.
 * A link is read as what it points at, so the target is held to the extension too.
 */
function readProse(file, allowed, extension) {
  if (!allowed(file)) return { file, problem: 'outside' };
  const bytes = readBytes(file);
  if (bytes === null) return { file, problem: 'unreadable' };
  if (!extension.test(realPath(file) || file)) return { file, problem: 'target' };
  const text = decodeText(bytes);
  return text === null ? { file, problem: 'binary' } : { file, text };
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
    usage: typeof raw.usage === 'string' && raw.usage.trim() ? raw.usage.trim() : null,
    tools: raw.tools,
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

const NOT_TEXT = 'is not text (binary content or an unsupported encoding — save it as UTF-8)';

const SKILL_PROBLEMS = {
  extension: 'is not a .md, .markdown or .txt file — only prose is compiled into a prompt',
  outside: 'resolves outside the squad folder — only the package\'s own files are compiled into a prompt',
  unreadable: 'is missing or unreadable — the bundle would ship the prompt without it',
  target: 'is a link to a file that is not a .md, .markdown or .txt file — only prose is compiled into a prompt',
  binary: `${NOT_TEXT} — only prose is compiled into a prompt`
};

const PROMPT_PROBLEMS = {
  outside: (file) => `reads its prompt from ${file}, which resolves outside the project — refused`,
  unreadable: (file) => `has no readable prompt at ${file} — the bundle would ship without this agent`,
  target: (file) => `reads its prompt from ${file}, a link to a file that is not a .md prompt — refused`,
  binary: (file) => `has a prompt at ${file} that ${NOT_TEXT} — refused`
};

/**
 * A file the bundle cannot compile. It blocks `squad:runtime` always; it is a
 * package finding only for a squad an application runs (see packageIssues).
 */
function refuse(ctx, message) {
  ctx.issues.push(message);
  ctx.compileIssues.push(message);
}

/** Skill text a runtime agent declares; a declared skill file that cannot be compiled is an issue. */
function readSkills(ctx, id, executor) {
  const declared = Array.isArray(ctx.manifest?.skills) ? ctx.manifest.skills : [];
  const insideSquad = (file) => staysInside(ctx.squadDir, file);
  const out = [];
  for (const slug of stringList(executor.skills) || []) {
    const skill = declared.find((item) => item && item.slug === slug && typeof item.file === 'string' && item.file.trim());
    if (!skill) continue;
    const named = skill.file.trim();
    const read = SKILL_EXTENSION.test(named) ? readProse(manifestPath(ctx.root, named), insideSquad, SKILL_EXTENSION) : { problem: 'extension' };
    if (read.problem) refuse(ctx, `Runtime agent "${id}" uses skill "${slug}" whose file ${skill.file} ${SKILL_PROBLEMS[read.problem]}`);
    else out.push({ slug, text: cleanPrompt(read.text) });
  }
  return out;
}

/**
 * The executor's prompt text, or null with the reason recorded as an issue.
 * A prompt lives in the project, or in the squad folder when that folder is a
 * link to a package kept elsewhere.
 */
function readExecutorPrompt(ctx, id, executor) {
  const allowed = (file) => staysInside(ctx.root, file) || staysInside(ctx.squadDir, file);
  const read = readProse(manifestPath(ctx.root, executor.file), allowed, PROMPT_EXTENSION);
  if (!read.problem) return read;
  refuse(ctx, `Runtime agent "${id}" ${PROMPT_PROBLEMS[read.problem](executor.file)}`);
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
    ...compileContract(ctx, id, entry),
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

/** Why no bundle is written at `rel` (posix, from a project root), or null. */
function placeProblem(rel, runtimeRel) {
  const lower = rel.toLowerCase();
  if (lower.split('/').some((part) => PROTECTED_FOLDERS.has(part))) return 'is refused: a bundle is never written under .git/ or node_modules/';
  if (lower.split('/')[0] === '.aioson' && !lower.startsWith(`${runtimeRel.toLowerCase()}/`)) {
    return 'is refused: inside .aioson/ the bundle is written only in the squad\'s own runtime/ folder, never over the manifest or another framework file';
  }
  return null;
}

/** The same question for where the path really lands, through any link on the way. */
function realPlaceProblem(ctx, file) {
  const realFile = realAncestor(file);
  const realRuntime = path.join(realAncestor(ctx.squadDir), 'runtime');
  // The squad's own runtime/ folder holds its bundle wherever a link takes the squad folder.
  if (isContainedPath(realRuntime, realFile)) return null;
  const realRoot = realAncestor(ctx.root);
  if (!isContainedPath(realRoot, realFile)) return 'is refused: it resolves outside the project through a link';
  return placeProblem(relPosix(realRoot, realFile), relPosix(realRoot, realRuntime));
}

/** 'folder', 'file' (anything else that exists, a dangling link included) or null. */
function entryKind(file) {
  if (isDirectory(file)) return 'folder';
  try { fs.lstatSync(file); return 'file'; } catch { return null; }
}

/** True when `file` holds a bundle this command wrote for this squad. */
function isOwnBundle(file, slug) {
  try {
    const data = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')));
    return data.schema === BUNDLE_SCHEMA && data.squad === slug && Array.isArray(data.agents);
  } catch {
    return false;
  }
}

/** What already sits at the target: only a previous bundle of this squad is ever overwritten. */
function occupantProblem(file, slug) {
  const kind = entryKind(file);
  if (kind === 'folder') return 'names a folder, not a file';
  if (kind === 'file' && !isOwnBundle(file, slug)) {
    return 'is refused: that file already exists and is not a runtime bundle of this squad — a compile never overwrites a project file';
  }
  return null;
}

function bundleProblem(ctx, file) {
  if (!/\.json$/i.test(file)) return 'is refused: the bundle is a .json file';
  if (!isContainedPath(ctx.root, file)) return 'is refused: it resolves outside the project';
  return placeProblem(relPosix(ctx.root, file), `.aioson/squads/${ctx.slug}/runtime`)
    || realPlaceProblem(ctx, file)
    || occupantProblem(file, ctx.slug);
}

/**
 * Where the bundle is written. The default is the squad's runtime/ folder;
 * driver.bundle may name any project .json path the application loads from —
 * never under .git/ or node_modules/, inside .aioson/ only the squad's
 * runtime/ folder, and never over a file that is not this squad's bundle
 * (package.json, the manifest, any other JSON). A refusal is an issue.
 */
function bundlePathFor(ctx, driver) {
  if (!driver || !driver.bundle) return path.join(ctx.squadDir, 'runtime', 'bundle.json');
  const file = manifestPath(ctx.root, driver.bundle);
  const problem = bundleProblem(ctx, file);
  if (!problem) return file;
  ctx.issues.push(`driver.bundle "${driver.bundle}" ${problem}`);
  return null;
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
 * The published bundle's state, reported apart from the prompt findings:
 * `squad:runtime` repairs it by writing — unless a finding stands, when the
 * command refuses to write and running it is never the advice.
 */
function publishedFinding(ctx, { state, file, declared }) {
  const command = `\`aioson squad:runtime . --squad=${ctx.slug}\``;
  const blocked = ctx.issues.length > 0;
  if (state === 'stale') {
    const next = blocked ? `${command} rewrites it only after the runtime findings of this report are fixed` : `run ${command}`;
    return { level: 'issue', message: `Runtime bundle ${relPosix(ctx.root, file)} no longer matches the package — the application is serving older prompts; ${next}` };
  }
  if (state !== 'absent' || !declared) return null;
  const next = blocked ? `${command} writes it only after the runtime findings of this report are fixed`
    : `run ${command} so the application loads the compiled prompts instead of the authoring files`;
  return { level: 'warning', message: `The manifest declares a driver but no runtime bundle exists — ${next}` };
}

/**
 * Application source that loads the squads folder while the manifest declares
 * no driver and no bundle was compiled: every check of this module is silent
 * for that squad. A path in a source file is evidence, not proof — advisory.
 */
function undeclaredReaders(ctx, driver, state, warnings) {
  if (driver || state !== 'absent') return [];
  const readers = readersOfSquad(ctx.root, ctx.slug);
  if (readers.length === 0) return readers;
  const shown = readers.slice(0, 3).join(', ') + (readers.length > 3 ? ` and ${readers.length - 3} more` : '');
  warnings.push(`Application source reads the squads folder (${shown}) and this manifest declares no driver — if that application sends these prompts to a model, they get no marker, hand-off, model tier or cache check and nothing tells when they drift; declare "driver" (.aioson/docs/squad/runtime-agents.md) and compile with \`aioson squad:runtime . --squad=${ctx.slug}\``);
  return readers;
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
  const ctx = { root, slug, squadDir: path.join(root, '.aioson', 'squads', slug), manifest: man, cacheFloor, issues, warnings, compileIssues: [], tools: compileTools(driver?.tools, issues, warnings) };
  // An agent that cannot be compiled is an issue (recorded by compileAgent), never a silent drop.
  const agents = entries.map((item) => compileAgent(ctx, item)).filter(Boolean);
  const undeclared = lintMarkers(agents, entries, driver, issues, warnings);
  lintPrompts(agents, Boolean(driver), cacheFloor, warnings);
  if (driver) lintContracts(agents, ctx.tools, warnings);

  const bundle = {
    schema: BUNDLE_SCHEMA,
    squad: slug,
    name: man?.name || slug,
    packageVersion: man?.packageVersion || null,
    variables: driver?.variables ? [...driver.variables].sort() : [],
    // Where the application records what each call spent; absent unless declared, so older bundles keep their bytes.
    ...(driver?.usage ? { usage: driver.usage } : {}),
    // Report-only fields stay out: the bundle depends on the package alone, never on a flag.
    agents: agents.map(({ source: _source, hadMetadata: _had, tierDeclared: _declared, cacheable: _cacheable, firstMarker: _first, ...agent }) => agent),
    totals: {
      agents: agents.length,
      bytes: agents.reduce((sum, agent) => sum + agent.bytes, 0),
      estimatedTokens: agents.reduce((sum, agent) => sum + agent.estimatedTokens, 0)
    }
  };
  bundle.hash = hashBundle(bundle);

  const file = bundlePathFor(ctx, driver);
  const state = bundleState(file, serializeBundle(bundle));
  // An application runs this squad when it declares a driver or a bundle was compiled.
  const runs = Boolean(driver) || state !== 'absent';
  const readers = undeclaredReaders(ctx, driver, state, warnings);

  return {
    issues,
    // What `squad:validate` reports: a file the bundle could not compile is a
    // finding of the package only when an application runs the squad.
    packageIssues: runs ? issues : issues.filter((issue) => !ctx.compileIssues.includes(issue)),
    warnings,
    published: publishedFinding(ctx, { state, file, declared: Boolean(driver) }),
    application: { declared: Boolean(driver), usage: driver?.usage || null, readers },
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
      applicationReaders: readers.length,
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
