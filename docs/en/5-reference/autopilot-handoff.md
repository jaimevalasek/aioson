# Streamlined feature autopilot

Autopilot removes mechanical handoff confirmations while preserving genuine user decisions and the human close/publish gate.

## Canonical route

```text
[optional raw-source Briefing → Refiner → user approval] → Product → Sheldon → Planner → DEV → QA → authorized closure or customer validation
```

Briefing and Refiner are pre-product intake when raw sources need framing. Sheldon is the mandatory independent hash-bound PRD review. The former consultants (Analyst, Architect, Discovery Design Doc, PM, Scope Check, UX/UI) were retired into Product, Planner, Refiner, and QA; their CLI ids still resolve to the absorbing agent, and none of them adds a stage or a mandatory artifact package.

MICRO, SMALL, and MEDIUM use the same route. Classification changes depth, risk coverage, and implementation budget—not the number of specification agents.

`@dev --auto` (or `aioson agent:prompt dev . --auto`) enables Autopilot for that activation even when the project default is off. `--step` disables it for that activation and wins if both flags are supplied. Neither option rewrites the persisted preference. In every mode, the chain stops after QA and waits for explicit human authorization before `feature:close`/publish.

New feature execution manifests use schema v2 and default to Autopilot. Their create-once `orchestration.mode` may keep that default, inherit the project setting, or force step-by-step mode. Effective Autopilot uses the manifest's `max_checkpoints` budget instead of the legacy one-checkpoint default. Existing v1 manifests remain valid and are never rewritten; an explicit `--step` disarm still wins.

## DEV execution

DEV reads the approved PRD, the single implementation plan, repository evidence, selected project rules/docs, and the non-blocking dossier.

If `agent-execution-{slug}.json` explicitly enables development lanes, DEV may dispatch different hosts/models for disjoint scopes:

```text
DEV → backend lane → frontend lane → DEV integration → QA
```

Lanes run sequentially in a shared worktree. They are runtime workers, not workflow stages or canonical agents. Missing host/model pauses unless the lane declares an applicable fallback. The current client never silently replaces an unavailable host with itself.

The manifest also routes Neural Chain work. DEV owns inspection/fix items. Test and security items route to Tester/Pentester only when those opt-in specialists are enabled; otherwise they fall back to DEV. DEV completion is blocked while its actionable items remain unresolved, and QA receives read-only oversight for independent revalidation.

Every plan phase ends with `aioson phase:next . --feature={slug} --finished={n} --note="<decisions not on disk>"`. The note goes to the dossier Agent Trail, and the command returns the next phase, or QA after the last one. What happens next depends on `phase_restart` in `project.context.md`:

- `auto` (the default inside AIOSON Play): the conversation ends. The Play continues with the next phase and types the kickoff from `aioson session:kickoff` — in a new conversation, or in the same one while its context is still small. A phase that starts fresh starts from its capsule, not from everything earlier phases read. Outside the Play nobody reads the request, so the agent itself starts the phase loop below and ends the conversation: the remaining phases run in sessions of their own.
- `suggest` (the default in a plain terminal): the chain continues in the same conversation, quotes the kickoff once so you can restart by hand, and offers once to run the remaining phases in sessions of their own — say yes and the agent starts the loop below.
- `off`: the chain continues as before.

**One session per phase without the Play.** You do not type this command: the agent starts it (`aioson phase:run . --feature={slug} --tool=<harness> --detach`), checks it when you ask how it is going (`--status`) and ends it when you ask (`--halt`). The loop runs as its own process, so it keeps going after the conversation that started it ends, and its sessions do not stop to ask for permissions. It does what the Play does for `auto`: it starts one new unattended session of the harness per open phase, each from its own kickoff, so no phase carries the conversation of the earlier ones. It knows a phase closed because `phase:next` recorded it (after the proof below), not by reading the conversation. A session that ends with its phase open is started again with the cause — the refused proof's output, or how the session ended — up to `--max-rekicks` times (2 by default); a harness that spent its usage window is waited for; a session that runs past `--timeout` minutes (180 by default) is ended. The loop stops at the QA handoff and shows the QA kickoff, and the same command continues from the first open phase after any stop. `--from`/`--to` bound the phases, `--dry-run` shows the phases and the first prompt without starting anything. While a loop is implementing a feature, a conversation that opens that feature is told so (`dev:resume-data` answers `phase_loop`) and does not implement it at the same time. Run without `--detach` in a terminal of your own, the same command shows each session's output live and Ctrl+C ends it.

The step from the last phase to QA is a stage handoff, so it follows Autopilot, not `phase_restart`: with Autopilot off (or `--step` on that activation) `phase:next` records nothing and tells the agent to stop and show you the QA kickoff.

Before it records a phase end, `phase:next` runs the DEV checks whose last measured run fits 60 seconds (`AIOSON_PHASE_PROOF_BUDGET_MS` changes the budget, `0` turns the proof off). A check that was green and is red now refuses the phase end and shows the end of the failing output, so the phase that broke the suite is the one that hears about it. `--unproven="<why>"` accepts an intended red once and records the reason in the dossier; the end of DEV still blocks on it. A check nobody measured yet, one slower than the budget, or one that was never green in the project never refuses a phase. At the end of DEV, `workflow:next --complete=dev` runs the detected build and tests itself, and QA reuses a result proved on the same files.

## Review

QA is the single default reviewer and receives a proportional budget:

- MICRO/Simple Plan: changed ACs, focused tests, one production-path smoke;
- SMALL: all feature ACs, focused regression, one production-path smoke;
- MEDIUM: deeper negative/integration checks only for named risks.

No QA agent runs between DEV phases. QA stops broad investigation after finding a reproducible implementation defect and returns the smallest correction packet. An unchanged diagnostic is not repeated more than twice.

Tester, Pentester, and Validator are disabled by default. They run only when enabled in `agent-execution-{slug}.json` and triggered by explicit user choice, approved-plan need, or a concrete QA finding. Classification alone never activates them. Tester/Pentester correction packets persist exact `allowed_fix_paths`; the CLI enforces the 3 behavior/5 total path budget, captures a Git baseline, and refuses the QA handoff after an out-of-scope diff. A direct pass over a disabled specialist requires `--manual` and does not mutate the manifest.

## Automatic closure and customer validation

With Autopilot, a feature final QA approved closes by itself, with every close gate; a blocked close stays open and is reported. Closing never commits or publishes. Step by step, the agent asks you in the chat (always close, only this one, leave it open), runs what you choose and remembers the standing answer. To change it later, tell any agent, or run `aioson feature:closure . --auto-close=off --by="Owner"` (`on` turns it back). `--step` never closes by itself in that activation.

Accepting a delivery with small known defects is a separate authorization: `aioson feature:closure . --enable --auto --by="Owner"`. Add `--allow-secondary` only to allow verified low-impact secondary criteria to move into Simple Plans. Revoke both with `aioson feature:closure . --disable --by="Owner"`.

If an external environment is unavailable, DEV records the check and continues independent work. Final QA retries the check. When only safe external checks remain, the feature leaves **In progress** for **Awaiting validation**, in every mode, and the workflow is released. Gate D stays pending. Read `.aioson/context/features/{slug}/validation.md` for verified results, test steps and expected outcomes.

When a check cannot run here at all (a revoked login, a machine nobody has), QA probes once, finishes the rest and asks you in the chat: fix the access, skip it for good (`--waive=<id> --as=skip`), or skip it now and try again in a later feature (`--as=recheck`). The criterion reads `WAIVED`, never approved. A check that ran and failed is a defect and cannot be waived.

List pending deliveries and plans with `aioson feature:closure . --list`. Resume with `aioson feature:triage . --resume={slug}` followed by `aioson workflow:next . --expect-feature={slug}`. QA must verify each outstanding check. Ask `@dev` for a Simple Plan for bounded fixes or start a new feature with `@briefing` for additional scope.

## Stop conditions

Autopilot pauses for:

- a genuine product/security decision;
- an unavailable requested host/model without explicit fallback;
- a blocking QA finding or exhausted correction limit;
- missing authority for external, destructive, deploy, publish, or release action.

Autopilot never runs `feature:close`, commit, publish, deploy, or release without explicit user approval.
