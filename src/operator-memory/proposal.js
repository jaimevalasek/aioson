'use strict';

/**
 * operator-memory — proposal CRUD (Phase 2, v1.13.0).
 *
 * Proposals are the pending-promotion queue. Each first detection writes a
 * proposal at proposals/{slug}.md with detected_count=1. Second detection
 * triggers promotion (see decision.js) — proposal removed, decision created
 * atomically via SQLite transaction wrapping fs ops.
 *
 * Schema (frontmatter-only file, no body):
 *   ---
 *   slug: ...
 *   signal_type: authorization | exclusion | correction | confirmation
 *   detected_count: 1
 *   first_detected: <ISO>
 *   last_detected: <ISO>
 *   quotes: [verbatim, ...] (capped at 5)
 *   proposal: <paraphrase>
 *   source_agent: <agent_name>
 *   proposal_fingerprint: <sha256[0..12]>
 *   ---
 */

const fs = require('node:fs');
const path = require('node:path');
const { ensureStorageTree, getStorageRoot } = require('./storage');
const { fingerprintProposal, isValidDecisionSlug } = require('./slug');
const { projectSets, recordProject } = require('./project-scope');
const { escapeYamlString, quotesToYaml, projectLines, readScalar, readMemoryFile } = require('./frontmatter');
const { writeAtomicallySync } = require('../lib/feature-registry-storage');

const MAX_QUOTES = 5;
const VALID_SIGNAL_TYPES = ['authorization', 'exclusion', 'correction', 'confirmation'];
const PROHIBITION_SIGNAL_TYPES = new Set(['exclusion', 'correction']);

// The same words said as a correction or exclusion after a softer signal are
// a prohibition now. Keeping the first type promoted it as an aging
// confirmation — archived as stale later, which a prohibition never is — and
// let it skip the complaint check every prohibition passes. Never downgraded.
// op:capture applies the same to a decision already promoted.
function strongerSignal(previous, next) {
  return PROHIBITION_SIGNAL_TYPES.has(next) && !PROHIBITION_SIGNAL_TYPES.has(previous) ? next : previous;
}

function proposalPath(identity, slug) {
  if (!isValidDecisionSlug(slug)) {
    throw new Error(`invalid proposal slug: ${JSON.stringify(String(slug)).slice(0, 120)}`);
  }
  return path.join(getStorageRoot(identity), 'proposals', `${slug}.md`);
}

function serializeProposal(data) {
  const lines = [
    '---',
    `slug: ${data.slug}`,
    `signal_type: ${data.signal_type}`,
    `detected_count: ${data.detected_count}`,
    `first_detected: ${data.first_detected}`,
    `last_detected: ${data.last_detected}`,
    `quotes:${quotesToYaml(data.quotes)}`,
    `proposal: ${escapeYamlString(data.proposal)}`,
    `source_agent: ${escapeYamlString(data.source_agent)}`,
    `proposal_fingerprint: ${escapeYamlString(data.proposal_fingerprint)}`
  ];
  if (data.feature_slug) lines.push(`feature_slug: ${escapeYamlString(data.feature_slug)}`);
  if (data.session_id) lines.push(`session_id: ${escapeYamlString(data.session_id)}`);
  if (projectSets(data).length > 0) lines.push(...projectLines(data));
  lines.push('---', '');
  return lines.join('\n');
}

function parseProposalFrontmatter(content) {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;
  const block = match[1];
  const out = {};
  let inQuotes = false;
  let quotes = [];
  for (const rawLine of block.split('\n')) {
    if (rawLine.startsWith('quotes:')) {
      const after = rawLine.slice('quotes:'.length).trim();
      if (after === '[]' || after === '') {
        if (after === '[]') { inQuotes = false; out.quotes = []; continue; }
        inQuotes = true; quotes = []; continue;
      }
      inQuotes = true; quotes = []; continue;
    }
    if (inQuotes) {
      const m = rawLine.match(/^\s+-\s+'?([\s\S]*?)'?\s*$/);
      if (m) {
        quotes.push(m[1].replace(/''/g, "'"));
        continue;
      } else {
        inQuotes = false;
        out.quotes = quotes;
        // fall through to parse this line as a regular field
      }
    }
    const fieldMatch = rawLine.match(/^([a-z_]+):\s*(.*)$/);
    if (fieldMatch) {
      const [, key, rawValue] = fieldMatch;
      let value = rawValue.trim();
      if (value.startsWith("'") && value.endsWith("'")) {
        value = value.slice(1, -1).replace(/''/g, "'");
      }
      out[key] = readScalar(rawValue, value, false);
    }
  }
  if (inQuotes) out.quotes = quotes;
  if (!out.quotes) out.quotes = [];
  return out;
}

function readProposal(identity, slug) {
  const filePath = proposalPath(identity, slug);
  if (!fs.existsSync(filePath)) return null;
  return parseProposalFrontmatter(readMemoryFile(filePath));
}

function writeProposal(identity, data) {
  ensureStorageTree(identity);
  const filePath = proposalPath(identity, data.slug);
  writeAtomicallySync(filePath, serializeProposal(data));
  return filePath;
}

function deleteProposal(identity, slug) {
  const filePath = proposalPath(identity, slug);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    return true;
  }
  return false;
}

/**
 * `project` (from resolveProjectScope) records where the signal was detected;
 * the distinct projects decide the scope the decision is promoted with. A
 * verbatim quote is kept on one line: its whitespace is collapsed.
 */
function captureSignal({ identity, slug, signal_type, quote, proposal, source_agent, feature_slug, session_id, project = null }) {
  if (!VALID_SIGNAL_TYPES.includes(signal_type)) {
    throw new Error(`Invalid signal_type '${signal_type}'. Must be one of: ${VALID_SIGNAL_TYPES.join(', ')}`);
  }
  const now = new Date().toISOString();
  const existing = readProposal(identity, slug);
  const trimmedQuote = String(quote || '').replace(/\s+/g, ' ').trim();

  if (existing) {
    existing.detected_count = Number(existing.detected_count || 1) + 1;
    existing.last_detected = now;
    existing.signal_type = strongerSignal(existing.signal_type, signal_type);
    if (trimmedQuote && !existing.quotes.includes(trimmedQuote)) {
      existing.quotes.push(trimmedQuote);
      if (existing.quotes.length > MAX_QUOTES) {
        existing.quotes = existing.quotes.slice(-MAX_QUOTES);
      }
    }
    const seen = recordProject(existing, project);
    existing.projects = seen.keys;
    existing.project_sets = seen.sets;
    existing.project_names = seen.names;
    writeProposal(identity, existing);
    return { proposal: existing, isNew: false };
  }

  const seen = recordProject({}, project);
  const fresh = {
    slug,
    signal_type,
    detected_count: 1,
    first_detected: now,
    last_detected: now,
    quotes: trimmedQuote ? [trimmedQuote] : [],
    proposal,
    source_agent: source_agent || 'unknown',
    proposal_fingerprint: fingerprintProposal(proposal),
    feature_slug: feature_slug || null,
    session_id: session_id || null,
    projects: seen.keys,
    project_sets: seen.sets,
    project_names: seen.names
  };
  writeProposal(identity, fresh);
  return { proposal: fresh, isNew: true };
}

module.exports = {
  captureSignal,
  readProposal,
  writeProposal,
  deleteProposal,
  proposalPath,
  serializeProposal,
  parseProposalFrontmatter,
  strongerSignal,
  MAX_QUOTES,
  VALID_SIGNAL_TYPES
};
