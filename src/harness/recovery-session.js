'use strict';

const { resolveOwnSession } = require('../lib/session-feature');
const { buildKickoffMap } = require('../lib/session-kickoff');
const { openRuntimeDb, appendRunEvent } = require('../runtime-store');

async function requestRecoverySession(targetDir, packet) {
  const agent = packet.stage === 'request_dev' ? 'dev' : 'validator';
  const flags = '--slug=' + packet.feature + ' --ticket=' + packet.ticket;
  const claim = 'aioson harness:recovery . ' + flags + ' --claim=' + agent + ' --json';
  const after = agent === 'dev'
    ? 'Reproduce the timed-out checks from the claim output, diagnose the cause, and preserve the acceptance criteria. When ready, run aioson harness:recovery . ' + flags + ' --recheck --json and follow its recovery action.'
    : 'Run the full independent harness validation. Apply the new verdict with --recover --ticket=' + packet.ticket
      + ' and --checked-at from the new check. Report any remaining blocker.';
  const instruction = 'First run ' + claim + '. Proceed only on ok=true. ' + after;
  const kickoff = buildKickoffMap({ targetDir, feature: packet.feature, agent, instruction });
  const local = { action: 'invoke', agent, feature: packet.feature, ticket: packet.ticket,
    directive: 'Start an isolated @' + agent + ' through the host now. Load .aioson/agents/' + agent
      + '.md for feature ' + packet.feature + '. ' + instruction };
  if (process.env.AIOSON_PLAY_VALIDATOR_RECOVERY !== '1') return local;
  const live = await resolveOwnSession(targetDir);
  if (!live) return local;
  const opened = await openRuntimeDb(targetDir, { mustExist: true });
  if (!opened) return local;
  try {
    const eventType = 'validator_recovery_requested';
    // Called under the feature lock. An acknowledgement is the destination's
    // claim, never the presence of this request in the Play event stream.
    const found = opened.db.prepare(`SELECT id FROM execution_events WHERE run_key=? AND event_type=?
      AND json_extract(payload_json, '$.ticket')=? AND json_extract(payload_json, '$.next_stage')=?`)
      .get(live.runKey, eventType, packet.ticket, agent);
    if (!found) appendRunEvent(opened.db, { runKey: live.runKey, eventType, phase: 'live',
      message: 'Requested ' + agent + ' for validation recovery of ' + packet.feature,
      payload: { feature: packet.feature, ticket: packet.ticket, next_stage: agent, kickoff } });
    return { action: 'requested', agent, feature: packet.feature, ticket: packet.ticket, session_key: live.sessionKey };
  } catch {
    return local;
  } finally {
    opened.db.close();
  }
}

module.exports = { requestRecoverySession };
