---
description: "QA findings that share no suspected file corrected at the same time, each in a copy of the project of its own, and brought back as patches before the contract runs once on the whole."
agents: [dev]
task_types: [implementation, debugging, correction]
triggers: [correction lanes, correction:lanes, parallel corrections, correções em paralelo, corrigir em paralelo, several findings]
---

# Correction lanes

A packet with several findings went to one DEV, who fixed them one after the other. Findings whose suspected files do not meet can be fixed at the same time. Each lane works in a copy of the project of its own, so a half-written file never breaks the tests of another lane; what each copy changed comes back as a patch, and the contract checks run once, on the whole.

## When

`workflow:next` says so in the correction it hands over, or `aioson correction:lanes . --feature={slug}` answers `parallel: true`. It does not split a packet when a finding names no suspected file, when every finding meets another in a file, or when `budget.correction_lanes` in `.aioson/config/verification.json` is below 2.

## Order

1. `aioson correction:lanes . --feature={slug} --start --json` opens one copy per lane (three at most), with the code as it is now, uncommitted work included, the installed dependencies linked and the `.env` files copied. Findings left over stay with you.
2. Start one worker per lane at once, in one message, with write access. Each gets one line: `Read <brief> and do what it says.`
   - Claude Code: one Agent call per lane with the `general-purpose` agent.
   - Codex: one `spawn_agent` per lane, then wait for all of them.
   - OpenCode: one `task` call per lane with the `general` agent.
   - A host without sub-agents, or whose workers cannot write outside the project (the copies are in the system's temporary folder): run `--drop` and correct the packet in order.
   Workers use the host's default model.
3. While they work, do not edit the files of any lane; correct the findings left over only after the collect.
4. `aioson correction:lanes . --feature={slug} --collect` brings back each lane that changed only its findings' files and their tests, and nothing that changed meanwhile in the project. A lane that was not applied names why, and its work is kept as a patch under `.aioson/runtime/review-cycles/{slug}/lanes/`: read it, and correct those findings here, in order. A copy that could not be read stays open and is named; `--collect` again, or `--drop` to give it up.
5. Read each worker's answer and the diff, run the focused tests of every finding in the project, then `aioson harness:check . --slug={slug} --changed`, and complete DEV as usual.

`--drop` closes every copy and applies nothing. While copies are open, `workflow:next --complete=dev` refuses: their work is not in the project yet.

## Never

- give a worker the project folder instead of its copy;
- let a worker run the app, a server, a database or the contract checks: they run once, in the project, after the collect;
- delete a copy by hand while lanes are open: `--drop` removes the links to the dependencies first.
