'use strict';

const { cleanCell } = require('./feature-completeness-format');

function hasPathPattern(value) {
  if (/[*?{}]/.test(value)) return true;
  // Next route parameters are literal directory names, never expanded globs.
  return String(value).split(/[\\/]/).some((segment) => /[[\]]/.test(segment)
    && !/^(?:\[(?:\.\.\.)?[A-Za-z_$][\w$-]*\]|\[\[\.\.\.[A-Za-z_$][\w$-]*\]\])$/.test(segment));
}

// Each name of a plan cell, without its verb, note or quotes.
function plannedNames(value) {
  return String(value || '')
    .replace(/<br\s*\/?>/gi, ',')
    .split(/[,;\n]/)
    .map((item) => cleanCell(item)
      .replace(/^\s*(?:create|modify|reuse|retire|criar|modificar|reusar|remover)\s*:\s*/i, '')
      .replace(/\s+\((?:create|modify|reuse|retire|new|existing|criar|modificar|reusar|novo|existente)\)\s*$/i, '')
      .trim())
    .filter((candidate) => candidate && !/^(?:https?:|[a-z]+\s)/i.test(candidate)
      && (/[\\/]/.test(candidate) || /\.[a-z0-9]{1,10}$/i.test(candidate)));
}

function extractPlannedPaths(value) {
  return [...new Set(plannedNames(value).filter((candidate) => !hasPathPattern(candidate)))];
}

module.exports = { extractPlannedPaths, plannedNames, hasPathPattern };
