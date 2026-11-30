'use strict';

/**
 * Walkthrough script contract: constants, validation/normalization, loading,
 * plus the small shared helpers (sanitization, clipping, polling) every other
 * part of the runner uses.
 */

const fs = require('node:fs/promises');
const crypto = require('node:crypto');

const SCHEMA = 1;
const DEFAULT_TIMEOUT_MS = 10000;
const DEFAULT_BOUNDARY_WAIT_MS = 3000;
const DEFAULT_SNAPSHOT_LINES = 80;
const MAX_SNAPSHOT_LINES = 400;
const MAX_CONSOLE_SAMPLES = 20;
const MAX_NETWORK_ROWS = 200;
const ID_RE = /\b(?:AC|PROM|CAP|REQ)-[A-Za-z0-9][\w.-]*/gi;
const SENSITIVE_TARGET_RE = /pass|senha|secret|token|pin\b|cvv|otp|mfa|credential|chave|api[-_ ]?key/i;
const LOGIN_WALL_RE = /(?:^|\/)(?:login|log-in|signin|sign-in|auth|sso|entrar)(?:\/|$|\?)/i;
const PRODUCTION_SECRET_NAME = /SECRET|API_KEY|PRIVATE|DATABASE_URL/i;
const ACTIONS = new Set(['goto', 'reload', 'back', 'click', 'dblclick', 'hover', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'wait', 'expect', 'snapshot', 'screenshot', 'eval', 'request', 'judge', 'each', 'caption']);
const MAX_SLOW_MO_MS = 5000;
const MAX_HOLD_MS = 60000;

// ---------------------------------------------------------------------------
// Script
// ---------------------------------------------------------------------------

function idsOf(value) {
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of list) {
    for (const match of String(item || '').match(ID_RE) || []) {
      const id = match.toUpperCase().replace(/[.,;:]+$/, '');
      if (!out.includes(id)) out.push(id);
    }
  }
  return out;
}

// Fields the action cannot run without: where to go, what to act on, what to type.
function targetErrors(step, action, where) {
  const errors = [];
  if (action === 'goto' && !step.url) errors.push(`${where}: goto needs \`url\``);
  if (['click', 'dblclick', 'hover', 'fill', 'type', 'select', 'check', 'uncheck'].includes(action) && !step.target) {
    errors.push(`${where}: ${action} needs \`target\``);
  }
  if (['fill', 'type', 'select'].includes(action) && step.value === undefined && step.value_env === undefined) errors.push(`${where}: ${action} needs \`value\``);
  return errors;
}

function valueEnvErrors(step, action, where) {
  const errors = [];
  if (step.value_env === undefined) return errors;
  if (!['fill', 'type'].includes(action)) errors.push(`${where}: \`value_env\` only works on fill and type`);
  if (step.value !== undefined) errors.push(`${where}: use \`value\` or \`value_env\`, never both`);
  if (typeof step.value_env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(step.value_env)) errors.push(`${where}: \`value_env\` must name an environment variable`);
  else if (PRODUCTION_SECRET_NAME.test(step.value_env)) errors.push(`${where}: \`value_env\` is for a seeded test account, and ${step.value_env} reads like a production secret`);
  return errors;
}

function argumentErrors(step, action, where) {
  const errors = [];
  if (action === 'press' && !step.key) errors.push(`${where}: press needs \`key\``);
  if (action === 'eval' && !step.expression) errors.push(`${where}: eval needs \`expression\``);
  if (action === 'expect' && !expectKind(step)) errors.push(`${where}: expect needs one of visible|hidden|text|contains|value|url|title|count|min|enabled|disabled|checked`);
  if (action === 'wait' && !(step.ms || step.target || step.url || step.text || step.idle)) errors.push(`${where}: wait needs ms|target|url|text|idle`);
  if (step.optional !== undefined && typeof step.optional !== 'boolean') errors.push(`${where}: optional must be true or false`);
  if (step.optional === true && ['each', 'judge'].includes(action)) errors.push(`${where}: ${action} cannot be optional`);
  return errors;
}

function captionErrors(step, where) {
  const errors = [];
  if (step.text !== undefined && typeof step.text !== 'string') errors.push(`${where}: caption \`text\` must be a string (empty clears the caption)`);
  if (step.ms !== undefined && !(Number(step.ms) >= 0 && Number(step.ms) <= MAX_HOLD_MS)) errors.push(`${where}: caption \`ms\` must be 0..${MAX_HOLD_MS}`);
  if (step.position !== undefined && !['top', 'bottom'].includes(step.position)) errors.push(`${where}: caption \`position\` must be top or bottom`);
  return errors;
}

// Every problem one step has, in the order a reader of the script meets them.
function stepErrors(step, action, where) {
  // Lazy: the scenario module reads helpers from this one.
  const { validateRequest, validateJudge } = require('./scenario');
  const errors = [...targetErrors(step, action, where), ...valueEnvErrors(step, action, where), ...argumentErrors(step, action, where)];
  if (action === 'caption') errors.push(...captionErrors(step, where));
  if (action === 'request') errors.push(...validateRequest(step, where));
  if (action === 'judge') errors.push(...validateJudge(step, where));
  return errors;
}

function loopEntry(entry, step, { errors, where, nested, ownIds }) {
  // Lazy, as in stepErrors.
  const { validateEach } = require('./scenario');
  errors.push(...validateEach(step, where, nested));
  const children = Array.isArray(step.steps) && !nested
    ? normalizeSteps(step.steps, errors, true, (child) => `${where}.steps[${child}]`)
    : [];
  entry.steps = children;
  entry.own_ids = ownIds;
  // The loop's ids include its children's, so a loop the run never
  // reached marks every id it would have proved as not reached.
  entry.ids = [...new Set([...ownIds, ...children.flatMap((child) => child.ids)])];
}

/**
 * Validate a parsed script. Returns `{ ok, errors, script }` with defaults
 * applied; never throws.
 */
function normalizeSteps(steps, errors, nested, label) {
  const normalized = [];
  (steps || []).forEach((step, index) => {
    const where = label(index);
    if (!step || typeof step !== 'object') {
      errors.push(`${where}: must be an object`);
      return;
    }
    const action = String(step.do || step.action || '').toLowerCase();
    if (!ACTIONS.has(action)) {
      errors.push(`${where}: unknown action "${action || '(missing)'}" (known: ${[...ACTIONS].join(', ')})`);
      return;
    }
    errors.push(...stepErrors(step, action, where));
    const ownIds = idsOf([step.ac, step.prom, step.ids, step.proves]);
    if (action === 'caption' && ownIds.length > 0) errors.push(`${where}: a caption is narration and proves nothing — move ${ownIds.join(', ')} to the step that checks it`);
    const entry = { ...step, do: action, ids: ownIds, index };
    if (action === 'each') loopEntry(entry, step, { errors, where, nested, ownIds });
    normalized.push(entry);
  });
  return normalized;
}

// A copy of the script's `vars`; anything but a plain object leaves none.
function varsOf(vars) {
  return vars && typeof vars === 'object' && !Array.isArray(vars) ? { ...vars } : {};
}

function normalizeScript(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['script must be a JSON object with a `steps` array'], script: null };
  }
  const steps = Array.isArray(raw.steps) ? raw.steps : null;
  if (!steps || steps.length === 0) errors.push('`steps` must be a non-empty array');
  errors.push(...require('./scenario').validateVars(raw.vars));
  const normalized = normalizeSteps(steps, errors, false, (index) => `step ${index}`);
  const script = {
    // Leading dots are stripped with the dashes: the name becomes the artifact
    // folder that the run clears, and `..` or `.` would name the report dir's
    // parent (`.aioson/context/` without a slug) or the report dir itself.
    name: String(raw.name || 'walkthrough').replace(/[^\w.-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '') || 'walkthrough',
    feature: raw.feature ? String(raw.feature) : '',
    scope: raw.scope === 'prototype' ? 'prototype' : 'delivery',
    url: raw.url ? String(raw.url) : '',
    file: raw.file ? String(raw.file) : '',
    viewport: raw.viewport && Number(raw.viewport.width) > 0 && Number(raw.viewport.height) > 0
      ? { width: Number(raw.viewport.width), height: Number(raw.viewport.height) }
      : { width: 1280, height: 720 },
    timeout: Number(raw.timeout) > 0 ? Number(raw.timeout) : DEFAULT_TIMEOUT_MS,
    boundary_wait: Number(raw.boundary_wait) > 0 ? Number(raw.boundary_wait) : DEFAULT_BOUNDARY_WAIT_MS,
    continue: Boolean(raw.continue),
    snapshot_lines: clampLines(raw.snapshot_lines),
    // Pause between browser actions, for a person watching a headed run.
    slow_mo: clampSlowMo(raw.slow_mo),
    vars: varsOf(raw.vars),
    steps: normalized
  };
  return { ok: errors.length === 0, errors, script };
}

function clampLines(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SNAPSHOT_LINES;
  return Math.min(Math.floor(n), MAX_SNAPSHOT_LINES);
}

function clampSlowMo(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_SLOW_MO_MS);
}

function expectKind(step) {
  for (const key of ['visible', 'hidden', 'text', 'contains', 'value', 'url', 'title', 'count', 'min', 'enabled', 'disabled', 'checked']) {
    if (step[key] !== undefined) return key;
  }
  return '';
}

async function loadScript(scriptPath) {
  let raw;
  try {
    raw = await fs.readFile(scriptPath, 'utf8');
  } catch (error) {
    return { ok: false, errors: [`cannot read script: ${error.message}`], script: null, raw: '' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { ok: false, errors: [`script is not valid JSON: ${error.message}`], script: null, raw };
  }
  return { ...normalizeScript(parsed), raw };
}

// ---------------------------------------------------------------------------
// Sanitization — what the report may carry
// ---------------------------------------------------------------------------

function sanitizeUrl(value) {
  const text = String(value || '');
  try {
    const u = new URL(text);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return text.replace(/[?#].*$/, '');
  }
}

function maskedValue(step) {
  if (step.mask === true || step.value_env !== undefined) return true;
  return SENSITIVE_TARGET_RE.test(String(step.target || '')) || SENSITIVE_TARGET_RE.test(String(step.note || ''));
}

function clip(text, max = 400) {
  const s = String(text === undefined ? '' : text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text)).digest('hex');
}

// ---------------------------------------------------------------------------
// Polling assertions (no @playwright/test dependency)
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, timeoutMs, { interval = 100, now = Date.now, wait = sleep } = {}) {
  const started = now();
  let last = { ok: false, detail: '' };
  for (;;) {
    try {
      last = await check();
      if (last && last.ok) return last;
    } catch (error) {
      last = { ok: false, detail: String(error && error.message || error) };
    }
    if (now() - started >= timeoutMs) return last || { ok: false, detail: 'timeout' };
    await wait(interval);
  }
}

module.exports = {
  SCHEMA,
  ACTIONS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_BOUNDARY_WAIT_MS,
  DEFAULT_SNAPSHOT_LINES,
  MAX_SNAPSHOT_LINES,
  MAX_CONSOLE_SAMPLES,
  MAX_NETWORK_ROWS,
  MAX_HOLD_MS,
  LOGIN_WALL_RE,
  idsOf,
  normalizeScript,
  clampLines,
  clampSlowMo,
  expectKind,
  loadScript,
  sanitizeUrl,
  maskedValue,
  clip,
  sha256,
  sleep,
  until
};
