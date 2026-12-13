'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseFrontmatterText: parseFrontmatter } = require('./frontmatter');

function withoutFences(content) {
  let fence = null;
  return String(content || '').split(/\r?\n/).map(line => {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null;
      return '';
    }
    return fence ? '' : line;
  }).join('\n');
}

function parsePlanPhases(content) {
  const text = withoutFences(content);
  const matches = [...text.matchAll(/^(#{2,3})\s+(?:Phase|Fase)\s+(\d+)(?:\s*[:—–-]\s*(.+)|\s*)$/gim)];
  return matches.map((match, i) => ({
    id: String(Number(match[2])),
    title: (match[3] || '').trim(),
    body: text.slice(match.index + match[0].length, matches[i + 1]?.index ?? text.length).split(new RegExp('^#{1,' + match[1].length + '}\\s+', 'm'))[0]
  }));
}

/**
 * `##`/`###` headings that name a phase number no phase tool reads — `## Phase
 * 2 (API)`, `## Phase 3. Filters`. The plan looks whole to a reader while
 * phase:next, the capsule and dev:progress skip those phases.
 */
function unparsedPhaseHeadings(content) {
  const known = new Set(parsePlanPhases(content).map((phase) => phase.id));
  return [...withoutFences(content).matchAll(/^#{2,3}[ \t]+(?:Phase|Fase)[ \t]+(\d+)\b.*$/gim)]
    .map((match) => ({ id: String(Number(match[1])), heading: match[0].trim() }))
    .filter((item) => !known.has(item.id));
}

const PHASE_OPENING = /^(#{2,3})\s+(?:Phase|Fase)\s+(\d+)(?:\s*[:—–-]\s*(.+)|\s*)$/i;

function afterFrontmatter(lines) {
  const close = lines[0] === '---' ? lines.indexOf('---', 1) : -1;
  return close === -1 ? 0 : close + 1;
}

// True when this heading opened a phase or a section, or ended one with nothing to keep.
function onPlanHeading(state, heading, line, rawLine) {
  const level = heading[1].length;
  if (state.phase && level <= state.phase.level) state.phase = null;
  const opened = state.phase ? null : PHASE_OPENING.exec(line);
  if (opened) {
    state.phase = { id: String(Number(opened[2])), title: (opened[3] || '').trim(), level, lines: [rawLine] };
    state.phases.push(state.phase);
    return true;
  }
  if (state.phase || level > 2) return false;
  state.section = level === 2 ? { title: heading[2].trim(), lines: [rawLine] } : null;
  if (state.section) state.sections.push(state.section);
  return true;
}

/**
 * The plan's text by section, fences intact: `phases` as `parsePlanPhases` reads
 * them, and `sections` for every other `##`, each with its heading line. A
 * `### Phase N` inside a parent section leaves the parent's prelude behind.
 */
function planSections(content) {
  const raw = String(content || '').replace(/\r\n/g, '\n');
  const rawLines = raw.split('\n');
  const lines = withoutFences(raw).split('\n');
  const state = { phases: [], sections: [], phase: null, section: null };
  for (let i = afterFrontmatter(lines); i < lines.length; i += 1) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(lines[i]);
    if (heading && onPlanHeading(state, heading, lines[i], rawLines[i])) continue;
    const open = state.phase || state.section;
    if (open) open.lines.push(rawLines[i]);
  }
  const text = (item) => item.lines.join('\n');
  return {
    phases: state.phases.map((item) => ({ id: item.id, title: item.title, text: text(item) })),
    sections: state.sections.map((item) => ({ title: item.title, text: text(item) }))
  };
}

function setPlanField(content, key, value) {
  const text = String(content || '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!match) return `---\n${key}: ${value}\n---\n\n${text}`;
  const lines = match[1].split('\n').filter(line => !line.startsWith(`${key}:`));
  lines.push(`${key}: ${value}`);
  return `---\n${lines.join('\n')}\n---${text.slice(match[0].length)}`;
}

async function readProjectFile(root, relative, encoding = 'utf8') {
  if (typeof relative !== 'string' || path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) throw new Error('Unsafe project path');
  const target = path.resolve(root, relative);
  const within = (base, file) => { const rel = path.relative(base, file); return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel); };
  if (!within(path.resolve(root), target)) throw new Error('Path escapes project');
  const [realRoot, realTarget, stat] = await Promise.all([fs.realpath(root), fs.realpath(target), fs.stat(target)]);
  if (!within(realRoot, realTarget) || !stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error('Unsafe or oversized project file');
  return fs.readFile(realTarget, encoding);
}

function sourcePrdPath(meta, slug) {
  const expected = `.aioson/context/prd${slug ? `-${slug}` : ''}.md`;
  const source = String(meta.source_prd || expected).replace(/\\/g, '/').replace(/^\.\//, '');
  if (source !== expected) throw new Error('source_prd must name this feature\'s canonical PRD');
  return source;
}

function contentHash(text) { return crypto.createHash('sha256').update(text).digest('hex'); }

async function planSourceStatus(root, slug, content) {
  const meta = parseFrontmatter(content);
  let source;
  try {
    source = sourcePrdPath(meta, slug);
    let text;
    try { text = await readProjectFile(root, source); }
    catch (error) {
      if (error.code !== 'ENOENT' || !slug) throw error;
      text = await readProjectFile(root, `.aioson/context/done/${slug}/prd-${slug}.md`);
    }
    const hash = contentHash(text);
    if (!meta.source_prd_sha256) return { freshness: 'unknown', stale: null, source, hash, reason: 'source_baseline_missing' };
    const stale = meta.source_prd_sha256 !== hash;
    return { freshness: stale ? 'stale' : 'current', stale, source, hash };
  } catch (error) {
    return { freshness: 'unknown', stale: null, source, reason: 'source_unavailable', error: error.message };
  }
}

module.exports = { parsePlanPhases, unparsedPhaseHeadings, planSections, withoutFences, setPlanField, readProjectFile, sourcePrdPath, contentHash, planSourceStatus };
