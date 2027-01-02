---
description: "QA findings corrected at the same time: part by DEV in the project, the others each in a copy of the project (a git worktree), joined back as git joins branches before the contract runs once on the whole."
agents: [dev]
task_types: [implementation, debugging, correction]
triggers: [correction lanes, correction:lanes, parallel corrections, correções em paralelo, corrigir em paralelo, several findings]
---

# Correction lanes

A packet with many findings went to one DEV, who fixed them one after the other: the correction is the longest wait of the cycle after the implementation itself. Findings whose files do not meet are fixed at the same time. You correct a part in the project, where the build is warm and the app and the database are; each other part goes to a worker in a copy of the project of its own, so a half-written file never breaks the tests of another. What the copies changed comes back joined with what the project is by then, and the contract checks run once, on the whole.

## When

`workflow:next`, `preflight` and `dev:resume-data` say so when the packet splits: `Correct these N findings at the same time`. Do it before the first edit; an order is not needed. `aioson correction:lanes . --feature={slug}` shows who corrects what.

It does not split, and says why, when there are fewer than four findings, when they all meet in the same files, when most of them have to stay in the project, or when `budget.correction_lanes` in `.aioson/config/verification.json` is below 2. What stays with you: a finding that names no file, and Rust, C, C++ and Swift, which a copy would compile from zero (one real app: 6 GB each).

## Order

1. `aioson correction:lanes . --feature={slug} --start --json` opens the copies (three at most), with the code as it is now, uncommitted work included, the installed dependencies linked and the `.env` files copied. `yours` are the findings you correct.
2. Start one worker per lane at once, in one message, in the background, with write access. Each gets one line: `Read <brief> and do what it says.`
   - Claude Code: one Agent call per lane with the `general-purpose` agent.
   - Codex: one `spawn_agent` per lane.
   - OpenCode: one `task` call per lane with the `general` agent.
   - A host without sub-agents, or whose workers cannot write outside the project (the copies are in the system's temporary folder): run `--drop` and correct the packet in order.
   Workers use the host's default model.
3. Correct your findings in the project while they work (after them, on a host that waits for its workers). Leave the files of the other lanes alone: two changes of the same lines do not join.
4. When all of them answered, `aioson correction:lanes . --feature={slug} --collect` joins each lane with the project and closes the copies. Two lanes may change one file in different places. It names the files a lane changed beyond its findings: read those changes. A lane that was not applied says why, and its work is kept as a patch under `.aioson/runtime/review-cycles/{slug}/lanes/`: read it, and bring it with `git apply --3way` or correct those findings here. A copy that could not be read stays open; `--collect` again, or `--drop` to give it up.
5. Read each worker's answer and the diff. Run in the project the tests a worker wrote and could not run, and the focused tests of every finding, then `aioson harness:check . --slug={slug} --changed`, and complete DEV as usual.

`--drop` closes every copy and applies nothing. While copies are open, `workflow:next --complete=dev` refuses: their work is not in the project yet. Copies a dead conversation left are closed by themselves, their work kept (`aioson worktree:copies .`).

## Never

- give a worker the project folder instead of its copy;
- let a worker run the app, a server, a database or the contract checks: they run once, in the project, after the collect;
- delete a copy by hand: `--drop` removes the links to the dependencies first.
