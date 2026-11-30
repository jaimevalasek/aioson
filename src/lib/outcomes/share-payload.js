'use strict';

/**
 * The text that leaves the machine — a markdown the person can read, whose
 * every line is generated from a strictly validated JSON block it carries.
 *
 *   # aioson: resultados compartilhados
 *   ...one section per delivery, in the person's language...
 *   ```json aioson-outcomes
 *   { "format": "aioson-outcomes", "version": 1, "deliveries": [...] }
 *   ```
 *
 * lintPayload is the blocking check before any send: exactly one data block,
 * the JSON passes the closed schema (no key it does not know, comments within
 * size and already scrubbed), and the WHOLE text is byte-for-byte what
 * renderPayload produces from that JSON. Nothing typed, pasted or appended
 * by anyone can ride along: a single extra character fails the send.
 */

const { practiceLabel, shapeLabel } = require('./practices');
const { PRACTICE_IDS } = require('./schema');
const { scrubComment, TEXT_MAX } = require('./scrub');

const FORMAT = 'aioson-outcomes';
const VERSION = 1;
const FENCE_OPEN = '```json aioson-outcomes';
const MAX_DELIVERIES = 200;
const MAX_BYTES = 64 * 1024;
const OUTCOME_SENT_KEYS = ['first_pass', 'fail_cycles', 'findings_critical', 'findings_high', 'findings_medium', 'findings_low', 'tokens', 'duration_hours', 'gate_reds'];
const VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:alpha|beta|rc)(?:\.\d{1,4})?)?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * The comments scrubbed again, by the scrub of this version: a comment stored
 * by an older, weaker scrub never leaves as it was stored. `names` are the
 * project's own names when the caller knows the project.
 */
function scrubDelivery(delivery, names = []) {
  if (!delivery || !delivery.feedback || typeof delivery.feedback !== 'object') return delivery;
  const fb = delivery.feedback;
  const good = typeof fb.good === 'string' ? scrubComment(fb.good, { names }) : fb.good;
  const bad = typeof fb.bad === 'string' ? scrubComment(fb.bad, { names }) : fb.bad;
  return good === fb.good && bad === fb.bad ? delivery : { ...delivery, feedback: { ...fb, good, bad } };
}

/** A record (schema.js) as a delivery to send; `id` comes from share.deliveryId. */
function toDelivery(record, id, { names = [] } = {}) {
  const outcome = {};
  for (const key of OUTCOME_SENT_KEYS) {
    const value = record.outcome ? record.outcome[key] : undefined;
    outcome[key] = value === undefined ? null : value;
  }
  const fb = record.feedback && record.feedback.answered_at ? record.feedback : null;
  return scrubDelivery({
    id,
    kind: record.kind,
    classification: record.classification,
    verdict: record.verdict,
    closed_on: String(record.closed_at).slice(0, 10),
    aioson_version: record.aioson_version,
    catalog_version: record.catalog_version,
    shape: record.shape,
    autopilot: record.autopilot,
    practices: Object.fromEntries(Object.entries(record.practices || {}).filter(([k]) => PRACTICE_IDS.includes(k))),
    outcome,
    feedback: fb ? { rating: fb.rating, good: fb.good, bad: fb.bad } : null
  }, names);
}

const T = {
  'pt-BR': {
    title: '# aioson: resultados compartilhados',
    intro: (v, d) => `Enviado pelo aioson ${v || '(versão desconhecida)'} em ${d}. Só números, categorias e a sua avaliação, já sem caminhos, links, e-mails, segredos, números longos, código e o nome do projeto. Nenhum texto do projeto.`,
    heading: (i, n, d) => `## Entrega ${i} de ${n}: ${d.kind === 'simple-plan' ? 'simple plan' : 'feature'} ${d.classification || 'sem classificação'}, fechada em ${d.closed_on}`,
    verdict: 'Veredito', shape: 'forma', autopilot: 'autopilot',
    used: 'Práticas usadas', unused: 'Práticas não usadas', none: 'nenhuma',
    result: 'Resultado', firstPass: 'QA de primeira', cycles: 'voltas de correção', findings: 'achados (crítico/alto/médio/baixo)', duration: 'duração', forced: 'gates forçados',
    yes: 'sim', no: 'não', rating: 'Sua nota', good: 'O que foi bom', bad: 'O que poderia ser melhor',
    data: 'Os mesmos dados, no formato que o aioson.com lê:'
  },
  en: {
    title: '# aioson: shared results',
    intro: (v, d) => `Sent by aioson ${v || '(unknown version)'} on ${d}. Only numbers, categories and your review, already without paths, links, e-mails, secrets, long numbers, code and the project name. No text of the project.`,
    heading: (i, n, d) => `## Delivery ${i} of ${n}: ${d.kind === 'simple-plan' ? 'simple plan' : 'feature'} ${d.classification || 'unclassified'}, closed on ${d.closed_on}`,
    verdict: 'Verdict', shape: 'shape', autopilot: 'autopilot',
    used: 'Practices used', unused: 'Practices not used', none: 'none',
    result: 'Result', firstPass: 'first-pass QA', cycles: 'fix rounds', findings: 'findings (critical/high/medium/low)', duration: 'duration', forced: 'gates forced',
    yes: 'yes', no: 'no', rating: 'Your rating', good: 'What went well', bad: 'What could be better',
    data: 'The same data, in the format aioson.com reads:'
  }
};

function show(value, L) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? L.yes : L.no;
  return String(value);
}

function deliveryLines(d, i, n, locale) {
  const L = T[locale];
  const o = d.outcome;
  const used = Object.entries(d.practices).filter(([, v]) => v === true).map(([k]) => practiceLabel(k, locale));
  const unused = Object.entries(d.practices).filter(([, v]) => v === false).map(([k]) => practiceLabel(k, locale));
  const findings = [o.findings_critical, o.findings_high, o.findings_medium, o.findings_low].map((v) => show(v, L)).join('/');
  const lines = [
    L.heading(i, n, d),
    '',
    `- ${L.verdict}: ${d.verdict}${d.shape ? ` · ${L.shape}: ${shapeLabel(d.shape, locale).replace(/^[^:]+:\s*/, '')}` : ''}${d.autopilot ? ` · ${L.autopilot}` : ''}`,
    `- ${L.used}: ${used.length ? used.join('; ') : L.none}`,
    `- ${L.unused}: ${unused.length ? unused.join('; ') : L.none}`,
    `- ${L.result}: ${L.firstPass} ${show(o.first_pass, L)} · ${L.cycles} ${show(o.fail_cycles, L)} · ${L.findings} ${findings} · ${L.duration} ${o.duration_hours === null ? '—' : `${o.duration_hours} h`} · ${L.forced} ${show(o.gate_reds, L)}`
  ];
  if (d.feedback) {
    if (d.feedback.rating !== null) lines.push(`- ${L.rating}: ${d.feedback.rating}/5`);
    if (d.feedback.good) lines.push(`- ${L.good}: ${d.feedback.good}`);
    if (d.feedback.bad) lines.push(`- ${L.bad}: ${d.feedback.bad}`);
  }
  return lines;
}

/** renderPayload(payload, locale) → the exact markdown that is sent. */
function renderPayload(payload, locale = 'pt-BR') {
  const key = String(locale).toLowerCase().startsWith('pt') ? 'pt-BR' : 'en';
  const L = T[key];
  const n = payload.deliveries.length;
  const lines = [L.title, '', L.intro(payload.aioson_version, payload.sent_at.slice(0, 10)), ''];
  payload.deliveries.forEach((d, i) => { lines.push(...deliveryLines(d, i + 1, n, key), ''); });
  lines.push(L.data, '', FENCE_OPEN, JSON.stringify(payload, null, 2), '```', '');
  return lines.join('\n');
}

function buildPayload(deliveries, { aiosonVersion = null, now = Date.now(), locale = 'pt-BR' } = {}) {
  const payload = {
    format: FORMAT,
    version: VERSION,
    sent_at: new Date(now).toISOString(),
    aioson_version: aiosonVersion,
    deliveries: deliveries.slice(0, MAX_DELIVERIES)
  };
  return { payload, markdown: renderPayload(payload, locale) };
}

// 2026-02-30 has the shape of a date and is not one (the server refuses it).
function isRealDate(value) {
  if (!DATE_RE.test(String(value))) return false;
  const at = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === value;
}

const isCount = (v) => Number.isInteger(v) && v >= 0 && v <= 1e12;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e9;
const sameKeys = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every((k) => keys.includes(k));

function checkComment(text, where, errors) {
  if (typeof text !== 'string' || text.length > TEXT_MAX) { errors.push(`${where} is not a comment`); return; }
  if (text && scrubComment(text) !== text) errors.push(`${where} is not scrubbed`);
}

function checkOutcome(o, i, errors) {
  if (!sameKeys(o, OUTCOME_SENT_KEYS)) { errors.push(`deliveries[${i}].outcome has a key outside the schema`); return; }
  for (const [k, v] of Object.entries(o)) {
    const ok = v === null || (k === 'first_pass' ? typeof v === 'boolean' : k === 'duration_hours' ? isNum(v) : isCount(v));
    if (!ok) errors.push(`deliveries[${i}].outcome.${k} has the wrong shape`);
  }
}

function checkDelivery(d, i, errors) {
  const keys = ['id', 'kind', 'classification', 'verdict', 'closed_on', 'aioson_version', 'catalog_version', 'shape', 'autopilot', 'practices', 'outcome', 'feedback'];
  if (!sameKeys(d, keys) || Object.keys(d).length !== keys.length) { errors.push(`deliveries[${i}] keys are not the schema`); return; }
  checkDeliveryIdentity(d, i, errors);
  checkDeliveryRun(d, i, errors);
  checkOutcome(d.outcome, i, errors);
  if (d.feedback !== null) checkSentFeedback(d.feedback, i, errors);
}

// Which delivery it is: id, kind, classification, verdict and close date.
function checkDeliveryIdentity(d, i, errors) {
  if (!/^[a-f0-9]{24}$/.test(String(d.id))) errors.push(`deliveries[${i}].id`);
  if (!['feature', 'simple-plan'].includes(d.kind)) errors.push(`deliveries[${i}].kind`);
  if (d.classification !== null && !['MICRO', 'SMALL', 'MEDIUM'].includes(d.classification)) errors.push(`deliveries[${i}].classification`);
  if (!['PASS', 'FAIL', 'ACCEPTED_WITH_FOLLOWUPS', 'DONE'].includes(d.verdict)) errors.push(`deliveries[${i}].verdict`);
  if (!isRealDate(d.closed_on)) errors.push(`deliveries[${i}].closed_on`);
}

// How it ran: aioson version, catalog, execution shape, Autopilot and practices.
function checkDeliveryRun(d, i, errors) {
  if (d.aioson_version !== null && !VERSION_RE.test(String(d.aioson_version))) errors.push(`deliveries[${i}].aioson_version`);
  if (!isCount(d.catalog_version) || d.catalog_version > 1000) errors.push(`deliveries[${i}].catalog_version`);
  if (d.shape !== null && !['simple-plan', 'single-dev', 'orchestrated'].includes(d.shape)) errors.push(`deliveries[${i}].shape`);
  if (d.autopilot !== null && typeof d.autopilot !== 'boolean') errors.push(`deliveries[${i}].autopilot`);
  if (!sameKeys(d.practices, PRACTICE_IDS) || Object.values(d.practices).some((v) => v !== null && typeof v !== 'boolean')) errors.push(`deliveries[${i}].practices`);
}

function checkSentFeedback(feedback, i, errors) {
  if (!sameKeys(feedback, ['rating', 'good', 'bad']) || Object.keys(feedback).length !== 3) { errors.push(`deliveries[${i}].feedback keys`); return; }
  if (feedback.rating !== null && !(Number.isInteger(feedback.rating) && feedback.rating >= 1 && feedback.rating <= 5)) errors.push(`deliveries[${i}].feedback.rating`);
  checkComment(feedback.good, `deliveries[${i}].feedback.good`, errors);
  checkComment(feedback.bad, `deliveries[${i}].feedback.bad`, errors);
}

function extractBlock(markdown) {
  const lines = String(markdown).split('\n');
  const opens = lines.map((l, i) => (l === FENCE_OPEN ? i : -1)).filter((i) => i >= 0);
  if (opens.length !== 1) return null;
  const close = lines.indexOf('```', opens[0] + 1);
  return close === -1 ? null : lines.slice(opens[0] + 1, close).join('\n');
}

/** The schema errors of one delivery ([] when it may be sent). */
function deliveryErrors(delivery) {
  const errors = [];
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) return ['not a delivery'];
  checkDelivery(delivery, 0, errors);
  return errors;
}

/**
 * Splits deliveries into payloads that each fit the send limits (MAX_BYTES
 * as rendered, MAX_DELIVERIES), in order. A queue of any size goes out in
 * several sends instead of failing the size check forever.
 */
function batchDeliveries(deliveries, { aiosonVersion = null, now = Date.now(), locale = 'pt-BR' } = {}) {
  const batches = [];
  let current = [];
  for (const delivery of deliveries) {
    const candidate = [...current, delivery];
    const built = buildPayload(candidate, { aiosonVersion, now, locale });
    if (current.length > 0 && (candidate.length > MAX_DELIVERIES || Buffer.byteLength(built.markdown) > MAX_BYTES)) {
      batches.push(buildPayload(current, { aiosonVersion, now, locale }));
      current = [delivery];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) batches.push(buildPayload(current, { aiosonVersion, now, locale }));
  return batches;
}

function checkPayloadFields(payload, errors) {
  if (!sameKeys(payload, ['format', 'version', 'sent_at', 'aioson_version', 'deliveries']) || Object.keys(payload).length !== 5) errors.push('payload keys are not the schema');
  if (payload.format !== FORMAT || payload.version !== VERSION) errors.push('format/version');
  if (!ISO_RE.test(String(payload.sent_at))) errors.push('sent_at');
  if (payload.aioson_version !== null && !VERSION_RE.test(String(payload.aioson_version))) errors.push('aioson_version');
  if (!Array.isArray(payload.deliveries) || payload.deliveries.length < 1 || payload.deliveries.length > MAX_DELIVERIES) errors.push('deliveries count');
  else payload.deliveries.forEach((d, i) => checkDelivery(d, i, errors));
}

/** lintPayload(markdown) → { ok, errors, payload } — the blocking check before a send. */
function lintPayload(markdown) {
  const errors = [];
  if (Buffer.byteLength(String(markdown)) > MAX_BYTES) return { ok: false, errors: ['payload is larger than 64 KiB'], payload: null };
  const block = extractBlock(markdown);
  if (block === null) return { ok: false, errors: ['exactly one aioson-outcomes data block is required'], payload: null };
  let payload;
  try { payload = JSON.parse(block); } catch { return { ok: false, errors: ['the data block is not JSON'], payload: null }; }
  // JSON.parse also yields null, numbers, strings and arrays; the field checks read an object.
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ok: false, errors: ['the data block is not a JSON object'], payload: null };
  checkPayloadFields(payload, errors);
  if (errors.length === 0 && markdown !== renderPayload(payload, 'pt-BR') && markdown !== renderPayload(payload, 'en')) {
    errors.push('the text is not exactly the text generated from its data block');
  }
  return { ok: errors.length === 0, errors, payload: errors.length === 0 ? payload : null };
}

module.exports = { MAX_BYTES, toDelivery, scrubDelivery, buildPayload, renderPayload, lintPayload, deliveryErrors, batchDeliveries };
