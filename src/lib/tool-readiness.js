'use strict';

// Can the AI CLI a live check depends on answer at all on this machine?
//
// `host:signature` already asks with one word and files the answer for a day.
// QA never asked: it built and ran whole walkthroughs against a CLI whose login
// had been revoked weeks before. This reads what is on file and names the one
// probe to run when nothing is; it never probes by itself.
const { TOOL_CAPS } = require('./tool-capabilities');
const { readSignatures, listSignatures } = require('./host-signature');

const REFUSAL_HOURS = 24;
const PROBE_FLAGS = '--unattended-probe=false --timeout=60000 --json';

function probeCommand(tool) {
  return TOOL_CAPS[tool]?.execution ? `aioson host:signature . --host=${tool} ${PROBE_FLAGS}` : null;
}

function answer(entries, now) {
  const fresh = entries.filter(entry => now - Date.parse(entry.checked_at) < REFUSAL_HOURS * 3600000)
    .sort((a, b) => Date.parse(b.checked_at) - Date.parse(a.checked_at));
  if (!fresh.length) return { state: 'unknown' };
  const last = fresh[0];
  const ready = last.status === 'valid';
  return { state: ready ? 'ready' : 'unavailable', ...(ready ? {} : { reason: last.reason || 'unknown' }), checked_at: last.checked_at };
}

/** `ready`, `unavailable` (with the reason) or `unknown` for each tool. */
async function toolReadiness(tools, { env = process.env, home, now = Date.now() } = {}) {
  const wanted = [...new Set((tools || []).map(tool => String(tool).trim().toLowerCase()).filter(Boolean))];
  if (!wanted.length) return [];
  const signatures = listSignatures(await readSignatures({ env, home }), now);
  return wanted.map(tool => {
    const found = answer(signatures.filter(entry => entry.host === tool), now);
    const probe = probeCommand(tool);
    return { tool, ...found, ...(probe && found.state !== 'ready' ? { probe } : {}) };
  });
}

module.exports = { toolReadiness };
