---
description: "First QA review split between read-only readers that work at the same time, with the contract checks running beside them; QA proves what they bring and writes one packet."
agents: [qa]
task_types: [verification, review, qa-report]
triggers: [parallel readers, qa:readers, first review, several reviewers, revisão em paralelo, leitores em paralelo, primeira rodada]
---

# Parallel readers of the first review

The first review used to stop at the first defect, and each new round found one more that was already there: one delivery took twelve rounds. The first review now finishes its sweep before the verdict, and the reading is split between readers that work at the same time while the contract checks run.

## Start

1. Start the contract checks, so they run while you read: `aioson harness:check . --slug={slug} --detach`. Until `--status` says the run ended, do not start the app or touch its test database; reading goes on.
2. Run `aioson qa:readers . --feature={slug} --json`. With `split: false`, read the delivery yourself (`reason` says why) and go to **Prove**.
3. Start every reader at once, in one message. Each gets one line: `Read <brief> and do what it says.`
   - Claude Code: one Agent call per reader with the read-only `Explore` agent.
   - Codex: one `spawn_agent` per reader, then wait for all of them.
   - OpenCode: one `task` call per reader with the read-only `explore` agent.
   - A host without sub-agents: read the briefs yourself, one after the other.
   Readers use the host's default model, never a stronger one than yours. `budget.review_readers` in `.aioson/config/verification.json` caps them: with 2, the files where the parts meet come back in `yours` and you read them; below 2 there are no briefs and you read the delivery.
4. Meanwhile do what readers cannot: the production path, the AC tests and their oracle, `rules:check`, the trace gaps. Once the checks ended, launch the app for the smoke.

## Prove

For every candidate a reader returns:

- reproduce it once, through the product's own path or a focused test; what does not reproduce is dropped, never reported;
- merge candidates with one cause, often seen by two readers from two sides;
- set the severity yourself against the Risk-first checklist; the reader's word is a suggestion.

Then write one correction packet with every confirmed defect of this delivery, minor ones included: a first review that leaves them out buys another round. Only a defect older than the delivery, and not Critical/High, goes to `aioson observe` instead. When `outside_plan` is above zero, decide whether those files belong to the delivery (a gap of the plan) or to other work.

## Do not

- give readers write tools, the app, the database or the network;
- start a second wave to make sure: one sweep, then the verdict;
- report a candidate you could not reproduce.
