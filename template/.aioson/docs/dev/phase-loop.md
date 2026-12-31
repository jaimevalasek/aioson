---
description: "Lean DEV phase loop — focused checks, a phase:next checkpoint per phase (next phase here or in a new session), one post-DEV QA."
agents: [dev]
task_types: [implementation, verification]
triggers: [phase loop, auto-continue phases, implementation checkpoints, phase:next, new session per phase]
---

# Lean DEV phase loop

Use this loop when `implementation-plan-{slug}.md` contains more than one vertical phase. A clean phase checkpoint never asks the user to continue and never launches QA early; `phase:next` (step 5) decides whether the next phase runs here or in a new conversation.

## Starting a phase in a new context

A Dev that starts fresh on a phase — from a `phase:next` kickoff, `aioson session:kickoff . --agent=dev --feature={slug} --phase={n}`, or after compaction — compiles the capsule before reading the plan or the PRD:

```bash
aioson dev:resume-data . --feature={slug} --phase={n} --capsule --resume
```

It carries the phase, the PRD rows it cites, what the branch already created (check it before writing a helper), the feature's open process/risk observations, and the plan's shared sections scoped to this phase. Open the full plan or PRD only for what it leaves out.

## After each phase

1. Run the phase's focused automated command and production-path check. Probe scripts, captures and saved output only this phase needs go to `.aioson/runtime/dev-probes/{slug}/`, which Git ignores — never the project root or the feature's folders. When only an owner or external environment can run a check, load `.aioson/docs/delivery-followups.md`, register it via `--defer` and continue independent work. Keep failed commands blocking. A dev server is not the production path: iterate on it if the plan names only one, then repeat the flows on the served build before calling the phase verified, and report the plan's gap. A `Runtime` line is a walkthrough under `.aioson/qa/walkthroughs/{slug}/`, run with `aioson browser:run` (write it once from `.aioson/docs/qa/browser-walkthrough.md`; log a seeded account in once with `--save-state`, start the others with `--state`). Write your own browser script only for what the instrument cannot express.
2. Check the project rules against what the phase wrote: `aioson rules:check . --changed`. A `HIGH` is a rule being broken and outranks the PRD, the plan, and any dossier deviation: fix it now or stop and report the conflict for a human to resolve on the rule file (it blocks the stage gate later anyway). With `divergence`, the tree already followed another convention: do not migrate or baseline; present the options the command prints. A `LOW` `duplicate-declaration` names an existing helper: import it and delete the copy, or say in the phase report why it stays.
3. Fix a failing check before advancing. Stop only after the configured retry limit or for a genuine product/security decision.
4. Update the dossier evidence and write the checkpoint (`--feature` and `--next` are required; `--phase` is the phase just finished):

   ```bash
   aioson dev:state:write . --feature={slug} --phase={n} --next="{next concrete step}" --context=prd,impl-plan 2>/dev/null || true
   ```

   Asked how long the rest will take, answer from `aioson dev:progress . --feature={slug}` (it projects from these stamps once two real intervals exist); without a measure, say so.
5. Close the phase (the last one waits for the end of DEV, below) with what only this conversation knows — decisions, rejected options and gotchas not already in the code, `dev-state.md` or the dossier; `--note=none` when there are none:

   ```bash
   aioson phase:next . --feature={slug} --finished={n} --note="{decisions not on disk}" --json
   ```

   Before recording anything it proves the boundary: the engine runs the project's own DEV checks (the detected build and test commands, or the dev-stage ones in `.aioson/quality.json`) whose last measured run fits the phase budget — 60 s, `AIOSON_PHASE_PROOF_BUDGET_MS` to change it, `0` to turn it off. A check already green on this exact tree costs nothing; one nobody measured yet, or slower than the budget, waits for the end of DEV and is listed under `proof.deferred`.

   - `ok: false` with `reason: phase_checks_failed` — a check that was green is red now: this phase broke it. Read `block` (the end of the failing output), fix, and close the phase again. Only when the red is intended (the plan makes it green in a later phase), close with `--unproven="{why}"`: the reason goes to the Agent Trail and the next phase's capsule, and the end of DEV still blocks on that check.
   - `proof.unproven` — the proof could not attribute a red to this phase (never green in this project, the tree moved under the run). Not a pass: say it in the phase report.

   It refuses a phase the plan does not have, records the note in the dossier Agent Trail, and returns `next_phase` (or `next_stage: qa`), `policy`, `kickoff`, `proof` and `directive`. Do what `directive` says:

   - `auto` — end the reply with one sentence: phase {n} is done and the Play continues with the next one. Then stop. Do no further work in this conversation, not even the next phase's preflight. In a session the phase loop started (`policy_source: loop`, below) the sentence names the loop; the rule is the same. Outside the Play the answer carries `loop_start: now`: run its `loop_command` yourself first, then say in one sentence that the remaining phases run in sessions of their own, and stop.
   - `suggest` — continue in this conversation, and quote `kickoff` once so the person can restart in a new conversation instead. When the answer carries `loop_command` (`loop_start: on_yes`), offer once, in plain words, to run each remaining phase in a session of its own; on a yes, run `loop_command` yourself and do no further work on this feature here. Never hand that command to the person to type.
   - `off` — continue in this conversation.

   The checkpoint is crash recovery and the next conversation's starting point, never a handoff or approval gate.

## One session per phase, outside the Play

Outside the Play nobody reopens the harness. The phase loop is that someone, and you drive it — the person never types its command:

```bash
aioson phase:run . --feature={slug} --tool={harness} --detach   # start: returns at once, the loop outlives this conversation
aioson phase:run . --feature={slug} --status                     # where it is, and what to do next
aioson phase:run . --feature={slug} --halt                       # end it; the open phase continues at the next start
```

Start it only with `--detach`, never as a foreground call under a shell timeout, and only from a `phase:next` answer that carries `loop_command` or from a `--status` answer that names the start. It opens one unattended headless session per open phase from this same kickoff, reads the `phase:next` close of each one in a local ledger, starts a phase again with the cause when its session ended without closing it, waits out a usage limit, and stops at the QA handoff. After you start it, this conversation implements nothing more of the feature: two writers on one phase is the collision the loop cannot see.

When the person comes back or asks how it is going, run `--status` and relay its one line in their words: the phase in progress, the cause that stopped it (fix it, then start it again with the command it names), or the QA kickoff once every phase is closed. `aioson dev:resume-data` answers `phase_loop` while a loop is implementing the feature: do not implement it in that conversation; tell the person, and use `--status` or `--halt`.

A session the loop starts is told so in its prompt (`PHASE LOOP:`): implement that one phase, close it with step 5, and end the reply.

## After the last phase

Run the full relevant build/tests and production-path smoke once, then `aioson verification:plan . --feature={slug} --trigger=end-of-feature`. `workflow:next --complete=dev` runs the detected build and tests itself and does not register the stage while one is red: its `[Technical Gate BLOCKED]` block carries the end of the failing output — fix and rerun. What passes there is QA's evidence while the tree stays unchanged, so QA does not run it again. Complete the DEV stage as the kernel says, through `agent:done`, and only then run step 5 for the last phase, adding the `--auto` or `--step` this activation was given. It returns `next_stage: qa`, and that handoff follows Autopilot: with Autopilot off the `directive` stops DEV here and quotes the QA kickoff for the person; with it on, under `auto`, QA starts in a new conversation with its own kickoff and never inherits this one. In a `phase:run` session the `directive` always stops DEV here: the loop ends at the QA handoff.

QA is the only default reviewer; Tester, Pentester, and Validator join only when explicitly enabled in `agent-execution-{slug}.json`, never by classification or phase count. Split development lanes follow `.aioson/docs/dev/execution-lanes.md`. Small project, small solution: no per-phase QA loop, no synthesized spec checkpoint, and no mandatory harness unless the approved plan deliberately requires one.
