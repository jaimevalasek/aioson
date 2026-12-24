'use strict';

/**
 * Before an application reaches real customers for the first time, its owner is
 * asked whether @pentester reviews it. Only an application that signs people
 * in, takes payment or keeps personal data is asked about, and only once: a
 * review of the whole application or the owner's recorded answer settles it.
 *
 * The answer is a project decision (`aioson decide … --record`), so it lives in
 * git with the reason, and an agent never answers in the owner's place.
 *
 * Read by the two doors an application leaves through: the @deployer check
 * (`verify:artifact --kind=publication-review`) and `system:publish`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { listSourceFiles, readText, CODE_EXTS, IGNORE_DIRS } = require('../../commands/audit-code');
const { slugOf } = require('../decision-precedent');
const { resolveProjectRoot } = require('../project-root');
const { isShipped, withoutComments, PASSWORD_CHECK } = require('./app-protection');

const QUESTION = 'Security review before the first publication';
const REVIEW_FIRST = 'review it first';
const PUBLISH_WITHOUT = 'publish without it';

const READ_EXTS = new Set([...CODE_EXTS, '.prisma', '.sql', '.json', '.txt', '.toml']);
const SKIP_DIRS = new Set([...IGNORE_DIRS, 'target', '.turbo', '.output']);
const MANIFEST = /(?:^|\/)(?:package\.json|composer\.json|requirements[^/]*\.txt|pyproject\.toml)$/i;
// Where a record's fields are declared, whatever the stack calls it.
const SCHEMA = /\.(?:prisma|sql)$|(?:^|\/)(?:models?|entit(?:y|ies)|migrations?)\/|(?:^|[/_.-])schema\.[^/]+$|(?:^|\/)models\.py$/i;

const SIGN_IN_PACKAGE = /["'](?:next-auth|better-auth|lucia|passport|express-session|iron-session|@aioson\/auth-sdk|@supabase\/ssr|@clerk\/[\w-]+|@auth0\/[\w-]+|laravel\/(?:sanctum|fortify|breeze|jetstream))["']/i;
const PAYMENT_PACKAGE = /["'](?:stripe|@stripe\/[\w-]+|mercadopago|@paypal\/[\w-]+|braintree|@adyen\/[\w-]+|asaas[\w-]*|pagarme|abacatepay[\w-]*|@lemonsqueezy\/[\w.-]+|@paddle\/[\w-]+|laravel\/cashier[\w-]*)["']|^\s*(?:stripe|mercadopago|braintree)\b/im;
const PAYMENT_HOST = /\bapi\.(?:stripe|mercadopago|asaas|pagar|pagseguro|abacatepay|paypal)\.|api-m\.paypal\./i;
const PERSONAL_FIELD = /(?:\b|_)(?:cpf|e_?mail|phone|telefone|celular|whatsapp|birth_?(?:date|day)|nascimento|endereco)(?:\b|_)|\b(?:email|phone|birth)[A-Z]\w*/;

const SURFACES = Object.freeze([
  { id: 'sign_in', label: 'sign-in', in: ({ rel, text }) => PASSWORD_CHECK.test(text) || (MANIFEST.test(rel) && SIGN_IN_PACKAGE.test(text)) },
  { id: 'payment', label: 'payment', in: ({ rel, text }) => (MANIFEST.test(rel) ? PAYMENT_PACKAGE.test(text) : PAYMENT_HOST.test(text)) },
  { id: 'personal_data', label: 'personal data', in: ({ rel, text }) => SCHEMA.test(rel) && PERSONAL_FIELD.test(text) }
]);

/** What the shipped code of the application handles, as surface ids. */
function sensitiveSurfaces(targetDir) {
  const found = new Set();
  for (const abs of listSourceFiles(targetDir, READ_EXTS, SKIP_DIRS)) {
    const rel = path.relative(targetDir, abs).split(path.sep).join('/');
    // Of the data files only the manifests speak for the application.
    if (!isShipped(rel) || (/\.(?:json|txt|toml)$/i.test(rel) && !MANIFEST.test(rel))) continue;
    const file = { rel, text: withoutComments(readText(abs) || '') };
    for (const surface of SURFACES) if (!found.has(surface.id) && surface.in(file)) found.add(surface.id);
    if (found.size === SURFACES.length) break;
  }
  return SURFACES.filter(({ id }) => found.has(id)).map(({ id }) => id);
}

function reviewFiles(dir, depth = 0) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return depth < 3 ? reviewFiles(full, depth + 1) : [];
    return /^security-findings-.+\.json$/.test(entry.name) ? [full] : [];
  });
}

/** The @pentester reviews on record: of the whole application, and of a part of it. */
function securityReviews(targetDir) {
  const reviews = { whole: [], parts: [] };
  for (const file of reviewFiles(path.join(targetDir, '.aioson', 'context'))) {
    let contract;
    try {
      contract = JSON.parse(fs.readFileSync(file, 'utf8')).review_contract;
    } catch {
      continue; // unreadable: it proves no review
    }
    if (!contract || contract.target_mode !== 'app_target') continue;
    const name = path.basename(file).replace(/^security-findings-|\.json$/g, '');
    (contract.scope_target === 'project' ? reviews.whole : reviews.parts).push(name);
  }
  return reviews;
}

/** What the owner answered, or null. */
function ownerAnswer(targetDir) {
  try {
    const text = fs.readFileSync(path.join(targetDir, '.aioson', 'docs', 'decisions', `${slugOf(QUESTION)}.md`), 'utf8');
    const match = /^\*\*(.+?)\*\* — decided/m.exec(text);
    return match ? match[1].trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * `ask` is true while nobody settled it: the application handles something
 * sensitive, no review covered the whole of it, and its owner has not said to
 * publish without one. The code is the application's folder; the reviews and
 * the answer belong to the project it sits in. `answerable` is false outside a
 * project, where no answer could be kept.
 */
function readPublicationReview(targetDir) {
  const surfaces = sensitiveSurfaces(targetDir);
  const root = resolveProjectRoot(targetDir);
  const { whole, parts } = securityReviews(root || targetDir);
  const answer = ownerAnswer(root || targetDir);
  return { ask: surfaces.length > 0 && whole.length === 0 && answer !== PUBLISH_WITHOUT, answerable: root !== null, surfaces, reviewed: whole, partly_reviewed: parts, answer };
}

const recordCommand = (by) => `aioson decide . --question="${QUESTION}" --options="${REVIEW_FIRST}|${PUBLISH_WITHOUT}" --record --choice="${PUBLISH_WITHOUT}" --why="<the owner's words>" --triggers="first publication,security review" --by=${by}`;

/** The question as the agent at the door reads it. */
function questionForAgent({ surfaces, partly_reviewed: parts, answer }) {
  const labels = SURFACES.filter(({ id }) => surfaces.includes(id)).map(({ label }) => label).join(', ');
  const soFar = parts.length > 0 ? ` (only a part was reviewed: ${parts.slice(0, 3).join(', ')})` : '';
  if (answer === REVIEW_FIRST) return `the owner chose a security review before publication and it was not done yet: run @pentester with --scope-mode=project before this application (${labels}) goes out`;
  return `this application handles ${labels} and no security review covered all of it${soFar}. Ask the owner now, in plain words, and wait: @pentester reviews it first (recommended: @pentester --scope-mode=project), or it is published without the review. Only if they choose to go without: ${recordCommand('@deployer')}`;
}

module.exports = { QUESTION, REVIEW_FIRST, PUBLISH_WITHOUT, readPublicationReview, sensitiveSurfaces, questionForAgent, recordCommand };
