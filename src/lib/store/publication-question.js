'use strict';

/**
 * The question `system:publish` asks before an application enters the store
 * for the first time without a security review (see publication-review.js).
 *
 * The first publication stops until the owner answers. An application already
 * in the store, a dry run and a build job only hear the notice: stopping there
 * would break an update its owner already relies on, or a job nobody watches.
 * A folder outside any AIOSON project has nowhere to keep an answer: same.
 */

const { readPublicationReview, recordCommand } = require('../security/publication-review');
const { isBuildJob } = require('../outcomes/feedback');
const { storeGet } = require('./http');

/** False when the store does not list it or cannot be asked: then it may be the first time. */
async function isInStore(site, slug) {
  try {
    const { systems } = await storeGet(`${site.baseUrl}/api/store/systems`, site.token);
    return Array.isArray(systems) && systems.some((system) => system && system.slug === slug);
  } catch {
    return false;
  }
}

async function askSecurityReview({ dir, site, slug, options, logger, t, env = process.env }) {
  const review = readPublicationReview(dir);
  if (!review.ask) return review;
  const surfaces = review.surfaces.map((id) => t(`system.surface_${id}`)).join(', ');
  const message = t('system.publish_security_question', { surfaces, record: recordCommand('@owner') });
  const onlyTell = options['dry-run'] || !review.answerable || isBuildJob(env) || await isInStore(site, slug);
  if (!onlyTell) throw new Error(message);
  logger.log(`  [WARN] ${message}`);
  return review;
}

module.exports = { askSecurityReview };
