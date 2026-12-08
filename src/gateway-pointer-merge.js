'use strict';

// Gateway pointer merge — the project's CLAUDE.md, AGENTS.md and OPENCODE.md
// carry one AIOSON line and nothing else from AIOSON.
//
// A client project may refuse edits to its own files. The AIOSON instructions
// (the template's CLAUDE.md / AGENTS.md / OPENCODE.md body) live in a kernel
// file under `.aioson/gateway/`; the root file holds only a pointer block
// between <!-- AIOSON:BEGIN --> and <!-- AIOSON:END -->:
//
//   CLAUDE.md   → `@.aioson/gateway/claude.kernel.md` (Claude Code imports it at
//                 session start, measured live: no tool call);
//   AGENTS.md   → a sentence telling the agent to read
//   OPENCODE.md   `.aioson/gateway/{agents,opencode}.kernel.md` first (Codex and
//                 OpenCode have no import; measured live, both open the file).
//
// The pointer never changes between releases, so `aioson update` rewrites the
// kernel and leaves the root file byte-identical. A project that still carries
// the full block (or a legacy unmanaged gateway) is converted once: the block
// becomes the pointer, and the entries AIOSON wrote for the project — squad
// lines, `## My agents`, `## Installed skills` — move to the kernel's project
// part, below PROJECT_PART_MARKER, which every update keeps.
//
// Kernel files are not named CLAUDE.md / AGENTS.md: Claude Code loads a nested
// CLAUDE.md on its own (and on Windows `claude.md` is the same name).

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { copyFileWithDir, toRelativeSafe } = require('./utils');
const { applyReplyLanguageBlock, blockLanguage, readProjectLanguage } = require('./lib/reply-language');

const MARKER_BEGIN = '<!-- AIOSON:BEGIN -->';
const MARKER_END = '<!-- AIOSON:END -->';
// Everything above it is rewritten by `aioson update`; kept short — the kernel
// is auto-loaded and counts against the 4,000-char gateway budget.
const PROJECT_PART_MARKER = '<!-- AIOSON:PROJECT — entries below are this project\'s; aioson update keeps them -->';

const GATEWAY_KERNELS = Object.freeze({
  'CLAUDE.md': '.aioson/gateway/claude.kernel.md',
  'AGENTS.md': '.aioson/gateway/agents.kernel.md',
  'OPENCODE.md': '.aioson/gateway/opencode.kernel.md'
});

const GATEWAY_POINTER_FILES = new Set(Object.keys(GATEWAY_KERNELS));

function isGatewayPointerPath(rel) {
  return GATEWAY_POINTER_FILES.has(rel);
}

function kernelRelFor(rootName) {
  return GATEWAY_KERNELS[rootName] || null;
}

/** The one line a root gateway file carries — stable across releases. */
function pointerLine(rootName) {
  const kernel = kernelRelFor(rootName);
  if (!kernel) throw new Error(`not a gateway file: ${rootName}`);
  if (rootName === 'CLAUDE.md') return `@${kernel}`;
  return `Before anything else, read \`${kernel}\` and follow it: it holds this project's AIOSON instructions.`;
}

function buildPointerBlock(rootName, eol = '\n') {
  return `${MARKER_BEGIN}${eol}${pointerLine(rootName)}${eol}${MARKER_END}${eol}`;
}

/** The kernel file: the template body, the project marker, then the project's entries. */
function buildKernel(templateContent, projectTail = '') {
  const body = String(templateContent || '').replace(/\s+$/, '');
  const tail = String(projectTail || '').replace(/^\s+/, '').replace(/\s+$/, '');
  return `${body}\n\n${PROJECT_PART_MARKER}\n${tail ? `\n${tail}\n` : ''}`;
}

function trimBlankLinesAfterBlock(content, rangeEnd) {
  let end = rangeEnd;
  while (content[end] === '\n' || content[end] === '\r') end += 1;
  return end;
}

// The block is an END and the BEGIN nearest before it. Pairing the FIRST
// BEGIN with the next END let a BEGIN that lost its END (a hand edit) swallow
// everything the user wrote between it and the block a later update appended.
function findBlockRange(content) {
  let from = 0;
  let endIdx;
  let start;
  for (;;) {
    endIdx = content.indexOf(MARKER_END, from);
    if (endIdx === -1) return null;
    start = content.lastIndexOf(MARKER_BEGIN, endIdx);
    if (start !== -1 && start >= from) break;
    from = endIdx + MARKER_END.length;
  }
  let end = endIdx + MARKER_END.length;
  if (content[end] === '\r') end += 1;
  if (content[end] === '\n') end += 1;
  return { start, end };
}

function isLegacyUnmanagedGateway(content) {
  const trimmed = String(content || '').trim();
  if (!trimmed.startsWith('# AIOSON')) return false;
  const hasBoot = trimmed.includes('## Mandatory first action') || trimmed.includes('## Boot');
  const hasProjectContext = trimmed.includes('.aioson/context/project.context.md');
  const hasAgentPointers = trimmed.includes('.aioson/agents/') || trimmed.includes('## Agent files') || trimmed.includes('## Agents');
  const hasManagedMarkers = trimmed.includes(MARKER_BEGIN) || trimmed.includes(MARKER_END);
  return hasBoot && hasProjectContext && hasAgentPointers && !hasManagedMarkers;
}

function stripLegacyUnmanagedGateway(content) {
  return isLegacyUnmanagedGateway(content) ? '' : content;
}

// ─── Project entries ──────────────────────────────────────────────────────

const SQUAD_BLOCK_RE = /<!-- AIOSON-SQUAD:([a-z0-9][a-z0-9-]*):(?:START|BEGIN) -->[\s\S]*?<!-- AIOSON-SQUAD:\1:END -->/g;
// Sections AIOSON commands write for the project (squad-agent-create, skill).
const PROJECT_SECTION_HEADERS = ['## My agents', '## Installed skills'];

function normalizeText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/**
 * Takes out of `content` the entries AIOSON wrote for the project: squad
 * blocks and the `## My agents` / `## Installed skills` sections. Returns what
 * is left and the entries, in their order of appearance.
 */
function extractProjectEntries(content) {
  const text = String(content || '');
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const entries = [];
  const withoutSquads = text.replace(SQUAD_BLOCK_RE, (whole) => {
    entries.push(whole.replace(/\r\n/g, '\n'));
    return '';
  });
  const lines = withoutSquads.split(/\r?\n/);
  const kept = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (PROJECT_SECTION_HEADERS.includes(line.trim())) {
      const section = [line.trim()];
      index += 1;
      while (index < lines.length && !/^#{1,2}\s/.test(lines[index]) && !lines[index].trim().startsWith('<!-- AIOSON')) {
        section.push(lines[index]);
        index += 1;
      }
      while (section.length > 1 && section[section.length - 1].trim() === '') section.pop();
      entries.push(section.join('\n'));
      continue;
    }
    kept.push(line);
    index += 1;
  }
  const rest = kept.join(eol).replace(/(\r?\n){3,}/g, `${eol}${eol}`);
  return { rest, entries };
}

/** Adds entries to a project tail, skipping what it already holds. */
function mergeProjectEntries(tail, entries) {
  let next = String(tail || '').replace(/\s+$/, '');
  for (const entry of entries) {
    const squad = /^<!-- AIOSON-SQUAD:([a-z0-9-]+):/.exec(entry);
    if (squad && next.includes(`<!-- AIOSON-SQUAD:${squad[1]}:`)) continue;
    const header = PROJECT_SECTION_HEADERS.find((h) => entry.startsWith(h));
    if (header && next.includes(header)) {
      const missing = entry.split('\n').slice(1).filter((line) => line.trim() && !next.includes(line.trim()));
      if (missing.length > 0) {
        const at = next.indexOf(header) + header.length;
        next = `${next.slice(0, at)}\n${missing.join('\n')}${next.slice(at)}`;
      }
      continue;
    }
    if (normalizeText(next).includes(normalizeText(entry))) continue;
    next = next ? `${next}\n\n${entry}` : entry;
  }
  return next;
}

/** The project part of a kernel file (below PROJECT_PART_MARKER), or its entries when the marker is gone. */
function kernelProjectTail(kernelContent) {
  if (kernelContent === null || kernelContent === undefined) return '';
  const text = String(kernelContent).replace(/\r\n/g, '\n');
  const at = text.indexOf(PROJECT_PART_MARKER);
  if (at !== -1) return text.slice(at + PROJECT_PART_MARKER.length).replace(/^\s+/, '').replace(/\s+$/, '');
  return mergeProjectEntries('', extractProjectEntries(text).entries);
}

// ─── Install / update ─────────────────────────────────────────────────────

async function readOrNull(file) {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

function nextRootContent(existing, rootName) {
  if (existing === null) return { next: buildPointerBlock(rootName), action: 'created' };
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const block = buildPointerBlock(rootName, eol);
  const range = findBlockRange(existing);
  if (range) {
    const before = stripLegacyUnmanagedGateway(existing.slice(0, range.start));
    const after = existing.slice(trimBlankLinesAfterBlock(existing, range.end));
    const cleanBefore = before.length === 0 || before.endsWith('\n') ? before : `${before}${eol}`;
    const tail = after.length > 0 ? `${eol}${after}` : '';
    return { next: `${cleanBefore}${block}${tail}`, action: 'block_updated' };
  }
  const clean = stripLegacyUnmanagedGateway(existing);
  if (clean.trim().length === 0) return { next: block, action: 'legacy_replaced' };
  const separator = clean.endsWith(`${eol}${eol}`) ? '' : clean.endsWith('\n') ? eol : `${eol}${eol}`;
  return { next: `${clean}${separator}${block}`, action: 'block_appended' };
}

// The project's entries: what the kernel already keeps, plus what a
// pre-pointer root file still holds (moved out of the root file).
function collectProjectTail(existingRoot, existingKernel) {
  const tail = kernelProjectTail(existingKernel);
  if (existingRoot === null) return { rootWithoutEntries: existingRoot, tail };
  const { rest, entries } = extractProjectEntries(existingRoot);
  if (entries.length === 0) return { rootWithoutEntries: existingRoot, tail };
  return { rootWithoutEntries: rest, tail: mergeProjectEntries(tail, entries) };
}

// Copies the root file aside before it changes. A dry run reports the path.
async function backupRootFile(targetPath, { backupRoot, targetDir, dryRun }) {
  const dest = path.join(backupRoot, toRelativeSafe(targetDir, targetPath));
  if (dryRun) return { backupPath: dest, backupError: null };
  try {
    await copyFileWithDir(targetPath, dest);
    return { backupPath: dest, backupError: null };
  } catch (err) {
    return { backupPath: null, backupError: err && err.message ? err.message : String(err) };
  }
}

/**
 * Writes the kernel under `.aioson/gateway/` and leaves the root file holding
 * only the pointer block. `action` describes the root file ('unchanged' when
 * neither file changed); `kernelRel`/`kernelChanged` describe the kernel.
 */
async function mergeGatewayPointer({ templatePath, targetPath, backupRoot, targetDir, dryRun = false }) {
  const rootName = path.basename(targetPath);
  const kernelRel = kernelRelFor(rootName);
  if (!kernelRel) throw new Error(`not a gateway file: ${rootName}`);
  const projectDir = path.dirname(targetPath);
  const kernelPath = path.join(projectDir, ...kernelRel.split('/'));

  const templateContent = await fs.readFile(templatePath, 'utf8');
  const existingRoot = await readOrNull(targetPath);
  const existingKernel = await readOrNull(kernelPath);
  const collected = collectProjectTail(existingRoot, existingKernel);
  const { rootWithoutEntries } = collected;
  // The reply-language block heads the project part, in the project's language (src/lib/reply-language.js).
  const tail = applyReplyLanguageBlock(collected.tail, readProjectLanguage(projectDir));

  // A squad entry is one line (src/squad/gateway-entry.js): an update rewrites
  // a legacy multi-line one in place.
  const kernelNext = require('./squad/gateway-entry').compactSquadBlocks(buildKernel(templateContent, tail), projectDir, { dryRun }).content;
  // A CRLF checkout of the same bytes is not a change.
  const kernelChanged = existingKernel === null || kernelNext !== existingKernel.replace(/\r\n/g, '\n');

  const root = nextRootContent(rootWithoutEntries, rootName);
  const rootChanged = root.next !== existingRoot;

  if (!rootChanged && !kernelChanged) return { action: 'unchanged', kernelRel, kernelChanged: false };

  const backup = rootChanged && existingRoot !== null && backupRoot && targetDir
    ? await backupRootFile(targetPath, { backupRoot, targetDir, dryRun })
    : { backupPath: null, backupError: null };

  if (!dryRun && kernelChanged) {
    await fs.mkdir(path.dirname(kernelPath), { recursive: true });
    await fs.writeFile(kernelPath, kernelNext, 'utf8');
  }
  if (!dryRun && rootChanged) await fs.writeFile(targetPath, root.next, 'utf8');
  return { action: rootChanged ? root.action : 'kernel_updated', rootChanged, kernelRel, kernelChanged, ...backup };
}

// ─── Readers and writers of a project's gateway ───────────────────────────

/**
 * Where AIOSON writes a project entry for one host: the kernel's project part
 * when the project has a kernel, else the root file itself (a project not yet
 * updated to the pointer layout). Null when the project has neither.
 */
function gatewayEntryTarget(projectDir, rootName) {
  const kernelRel = kernelRelFor(rootName);
  if (!kernelRel) return null;
  const kernelPath = path.join(projectDir, ...kernelRel.split('/'));
  const rootPath = path.join(projectDir, rootName);
  let root = null;
  try { root = fsSync.readFileSync(rootPath, 'utf8'); } catch { /* absent */ }
  // A kernel the root file does not name is never read: the entry then goes
  // where the host looks, the root file.
  const kernelRead = root === null || root.includes(kernelRel);
  if (kernelRead && fsSync.existsSync(kernelPath)) return { file: kernelPath, rel: kernelRel, kernel: true };
  if (root !== null) return { file: rootPath, rel: rootName, kernel: false };
  return null;
}

/**
 * Applies `edit(text) → text` to the project entries of one host's gateway
 * (sync). In a kernel only the part below PROJECT_PART_MARKER is handed to `edit`,
 * so an entry never lands in the part an update rewrites. Returns
 * `{ file, rel, changed }`, or null when the project has no such gateway.
 */
function editGatewayEntries(projectDir, rootName, edit, { dryRun = false } = {}) {
  const target = gatewayEntryTarget(projectDir, rootName);
  if (!target) return null;
  const content = fsSync.readFileSync(target.file, 'utf8');
  let next;
  if (target.kernel) {
    const normalized = content.replace(/\r\n/g, '\n');
    const at = normalized.indexOf(PROJECT_PART_MARKER);
    const head = at === -1 ? normalized.replace(/\s+$/, '') : normalized.slice(0, at).replace(/\s+$/, '');
    const tail = at === -1 ? '' : normalized.slice(at + PROJECT_PART_MARKER.length).replace(/^\s+/, '');
    const editedTail = String(edit(tail) || '').replace(/^\s+/, '').replace(/\s+$/, '');
    next = `${head}\n\n${PROJECT_PART_MARKER}\n${editedTail ? `\n${editedTail}\n` : ''}`;
  } else {
    next = edit(content);
  }
  const changed = next !== content;
  if (changed && !dryRun) fsSync.writeFileSync(target.file, next, 'utf8');
  return { file: target.file, rel: target.rel, changed };
}

/**
 * What a host reads as the project's AIOSON instructions: the root file, plus
 * the kernel only when the root file names it — a kernel nothing points to is
 * never read. Null when the root file is absent.
 */
function readGatewayInstructions(projectDir, rootName) {
  let root;
  try { root = fsSync.readFileSync(path.join(projectDir, rootName), 'utf8'); } catch { return null; }
  const kernelRel = kernelRelFor(rootName);
  if (!kernelRel || !root.includes(kernelRel)) return root;
  try {
    return `${root}\n${fsSync.readFileSync(path.join(projectDir, ...kernelRel.split('/')), 'utf8')}`;
  } catch {
    return root;
  }
}

// ─── The reply-language block ──────────────────────────────────────────────

/** The kernels a host reads for this project (a kernel no root file names is never read). */
function readKernelTargets(projectDir) {
  return Object.keys(GATEWAY_KERNELS)
    .map((rootName) => ({ rootName, target: gatewayEntryTarget(projectDir, rootName) }))
    .filter(({ target }) => target && target.kernel);
}

/**
 * Writes the reply-language block for the project's current language into
 * every kernel a host reads — after setup or locale:apply changed the
 * language. Root files are never touched: install/update write only inside
 * `.aioson/`. `{ language, files: [{ rel, changed }] }`.
 */
function syncReplyLanguage(projectDir, { dryRun = false } = {}) {
  const language = readProjectLanguage(projectDir);
  if (!language) return { language: null, files: [] };
  const files = readKernelTargets(projectDir).map(({ rootName }) => {
    const result = editGatewayEntries(projectDir, rootName, (tail) => applyReplyLanguageBlock(tail, language), { dryRun });
    return { rel: result.rel, changed: result.changed };
  });
  return { language, files };
}

/** Each read kernel and the language its block names (null: no block), next to the project's. */
function replyLanguageStatus(projectDir) {
  const expected = readProjectLanguage(projectDir);
  const kernels = readKernelTargets(projectDir).map(({ target }) => {
    let content = '';
    try { content = fsSync.readFileSync(target.file, 'utf8'); } catch { /* vanished */ }
    const block = blockLanguage(content);
    return { rel: target.rel, block, ok: Boolean(expected && block && block.toLowerCase() === expected.toLowerCase()) };
  });
  return { expected, kernels };
}

module.exports = {
  syncReplyLanguage,
  replyLanguageStatus,
  MARKER_BEGIN,
  MARKER_END,
  PROJECT_PART_MARKER,
  GATEWAY_KERNELS,
  GATEWAY_POINTER_FILES,
  isGatewayPointerPath,
  kernelRelFor,
  buildPointerBlock,
  buildKernel,
  findBlockRange,
  isLegacyUnmanagedGateway,
  mergeGatewayPointer,
  gatewayEntryTarget,
  editGatewayEntries,
  readGatewayInstructions
};
