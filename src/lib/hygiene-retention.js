'use strict';

/**
 * `.aioson/context/hygiene-retention.md` — the paths the owner keeps on
 * purpose, one table row each: `| <path> | retained | <reason> | <date> |`.
 * hygiene:scan stops listing them and storage:triage never removes them, not
 * even with the group they belong to.
 */

const fs = require('node:fs');
const path = require('node:path');

const HYGIENE_RETENTION_FILE = 'hygiene-retention.md';
// A path aioson owns is kept whatever the second column says (older files
// wrote other words there); any other path needs the word `retained`.
const OWN_PATH_ROW = /^\|\s*`?((?:\.aioson|researchs)\/[^|`]+?)`?\s*\|/;
const RETAINED_ROW = /^\|\s*`?([^|`]+?)`?\s*\|\s*retained\s*\|/i;

function parseRetainedPaths(content) {
  const retained = new Set();
  for (const line of String(content || '').split(/\r?\n/)) {
    const match = line.match(OWN_PATH_ROW) || line.match(RETAINED_ROW);
    if (match) retained.add(match[1].trim().replace(/\/$/, ''));
  }
  return retained;
}

function readRetainedPaths(targetDir) {
  try {
    return parseRetainedPaths(fs.readFileSync(path.join(targetDir, '.aioson', 'context', HYGIENE_RETENTION_FILE), 'utf8'));
  } catch {
    return new Set();
  }
}

module.exports = { HYGIENE_RETENTION_FILE, parseRetainedPaths, readRetainedPaths };
