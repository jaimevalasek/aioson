'use strict';

/**
 * aioson briefing:attach . --slug=<slug> <file>... [--pasted=<n>] [--json]
 *
 * Keeps the screens and files the person gave in the chat with the delivery
 * (lib/briefing-attach.js): files are copied into plans/{slug}/attached/,
 * images that exist only in the chat are counted with --pasted.
 */

const fs = require('node:fs');
const { resolveTargetDir, resolveOperandPath } = require('../lib/project-root');
const { attachFiles, recordPasted, MAX_FILE_BYTES } = require('../lib/briefing-attach');

const REASONS = {
  not_found: 'not found',
  not_a_regular_file: 'not a regular file (folders and links are not copied)',
  too_large: `larger than ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB`,
  blocked_type: 'a secret or binary type the source pack never takes',
  unsupported_type: 'a type the source pack does not read (images, PDF, text, data and SQL only)',
  already_attached: 'already attached'
};

function fail(logger, options, message, reason) {
  if (!options.json) logger.error(message);
  return { ok: false, reason, exitCode: 1 };
}

async function runBriefingAttach({ args = [], options = {}, logger }) {
  const targetDir = resolveTargetDir(args);
  const slug = String(options.slug || options.feature || '').trim();
  if (!slug) return fail(logger, options, 'briefing:attach — pass --slug=<slug> (the briefing these files belong to)', 'missing_slug');
  if (args[0] && fs.existsSync(args[0]) && !fs.statSync(args[0]).isDirectory()) {
    return fail(logger, options, 'briefing:attach — the first argument is the project folder: aioson briefing:attach . --slug=<slug> <file>...', 'project_dir_first');
  }
  const files = args.slice(1).map((file) => resolveOperandPath(targetDir, file));
  const hasPasted = options.pasted !== undefined && options.pasted !== true;
  if (files.length === 0 && !hasPasted) {
    return fail(logger, options, 'briefing:attach — name the files (aioson briefing:attach . --slug=<slug> <file>...) or count the images that exist only in the chat (--pasted=<n>)', 'nothing_to_attach');
  }

  const result = { ok: true, slug, attached: [], skipped: [], pasted: null };
  if (files.length > 0) {
    const copied = attachFiles(targetDir, slug, files);
    if (!copied.ok) return fail(logger, options, `briefing:attach — ${copyRefusal(copied.reason, slug)}`, copied.reason);
    Object.assign(result, { dir: copied.dir, attached: copied.attached, skipped: copied.skipped });
  }
  if (hasPasted) {
    const pasted = recordPasted(targetDir, slug, options.pasted);
    if (!pasted.ok) return fail(logger, options, `briefing:attach — --pasted takes a whole number from 0 to 200 (${pasted.reason})`, pasted.reason);
    result.pasted = { file: pasted.file, images: pasted.pasted_images };
  }

  if (options.json) return result;
  logAttachResult(logger, result, slug);
  return result;
}

function copyRefusal(reason, slug) {
  return reason === 'destination_outside_project'
    ? `plans/${slug}/attached/ resolves outside the project (a link or junction in the way); nothing was copied`
    : reason;
}

function logAttachResult(logger, result, slug) {
  if (result.attached.length > 0) {
    logger.log(`briefing:attach — ${result.attached.length} file(s) kept in ${result.dir}/: ${result.attached.map((a) => a.to.split('/').pop()).join(', ')}`);
    logger.log(`Next: list them in the briefing's ## Sources (aioson briefing:sources . --slug=${slug} --json gives the SRC rows) and keep plans/${slug}/ in source_plans.`);
  }
  for (const s of result.skipped) logger.log(`  skipped ${s.file} — ${REASONS[s.reason] || s.reason}${s.as ? ` (as ${s.as})` : ''}`);
  if (result.pasted) {
    logger.log(`briefing:attach — ${result.pasted.images} image(s) pasted in the chat recorded for ${slug} (${result.pasted.file}).`);
    if (result.pasted.images > 0) logger.log('They live only in this chat: describe each screen in the briefing (layout, fields, actions), and attach the files if the person has them.');
  }
}

module.exports = { runBriefingAttach };
