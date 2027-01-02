---
description: "Two chats open on one project folder — what they share (the working tree, the workflow binding, the project-level dev-state), what already keeps them apart (each host chat keeps its own feature, across a Claude Code /clear too), which sessions count as working here, and the two ways to isolate them (an own live session per chat, or a git worktree per chat). Read when a gate blocks with implementation_changed_during_checks, workflow:next says Workflow binding mismatch or workflow_feature_held, feature:current returns held_by_other_chat or held_by_other_session, or dev:resume-data returns ambiguous open_threads."
agents: [dev, neo]
task_types: [continuity, parallel-work, recovery]
triggers: [two chats, another chat open, other chat, second chat, same folder, parallel sessions, parallel chats, concurrent edit, concurrent session, implementation_changed_during_checks, workflow binding mismatch, workflow_feature_held, ambiguous open_threads, held_by_other_chat, held_by_other_session, git worktree per chat, dois chats, outro chat, chat ao lado, mesma pasta, em paralelo, sessões em paralelo, outra sessão, dos chats, otro chat, misma carpeta, en paralelo]
---

# Parallel sessions — two chats on one folder

One folder is one working tree, one git index, one `HEAD`, and one `.aioson/`. Two chats on it share all of that, whatever parts of the system they touch: the shared things are per project, not per area.

## What they share, and what already holds

| State | Two plain chats on one folder | What keeps them apart |
|---|---|---|
| Working tree, index, `HEAD` | One. Every changed-files measurement (`delivery:parity` at `agent:done`, the technical gate's fingerprint, `rules:check --changed`, `commit:prepare`) sees both chats' edits. | Only a worktree per chat. |
| `project-pulse.md` `active_feature` | One file per project: the chat that runs `pulse:update --feature=<slug>` last rewrites it. | Each chat answers from its own record (below): `feature:current`, `context:select`/`context:brief`, `dev:resume-data`, the observation tag and `workflow:next` read the chat's feature before the pulse. |
| The workflow binding (`workflow.state.json`) | One per project: it follows the feature of the chat that runs `workflow:next --expect-feature=<slug>`, and the other feature's progress waits archived under `features/<slug>/workflow.state.json` until its chat runs `workflow:next` again. | Already safe, as long as each chat names its feature. |
| Project-level `dev-state.md` | One front open: its copy. Two or more written within 7 days: their index (`kind: open-fronts-index`, no `active_feature`), rewritten at every `dev:state:write`. | `features/<slug>/dev-state.md` is per front; `context:brief --feature=<slug>` binds that one for @dev, never the other chat's. |
| `features.md` | One writer, locked. | Already safe. |
| A Simple Plan | Never touches the binding, the pulse or `workflow:next`. | Already safe: the cheapest way to run a second chat beside a feature. |

## Each chat keeps its own feature

The host tells every command it runs which chat it belongs to, and aioson keeps one record per chat in `.aioson/runtime/chats/<key>.json`. A command that names a feature (`--feature`, `--expect-feature`) writes it.

| Host | Variable | One chat is |
|---|---|---|
| Claude Code | `CLAUDE_CODE_SESSION_ID` | one conversation |
| Codex | `CODEX_THREAD_ID` | one thread |
| agy (Antigravity) | `ANTIGRAVITY_CONVERSATION_ID` | one conversation |
| OpenCode | `OPENCODE_PID` | one OpenCode window (it exports no session id, so a new session inside the same window is the same chat) |

- A host started from another one inherits that host's variable and adds its own. The record is keyed by all of them together, so the inner chat never takes the outer chat's feature.
- `/clear` in Claude Code starts a new conversation (a new `CLAUDE_CODE_SESSION_ID`) inside the same process (`CLAUDE_PID` unchanged). Each process keeps a pointer to the conversation that last spoke in it (`.aioson/runtime/chats/windows/`), set at every SessionStart and every record written. At SessionStart `clear` the new conversation takes the feature of the one the pointer names, and the old record is marked `superseded_by`: no other session works there. Only a clear in the same process moves a feature; another process, or a later one that got a reused pid (its own startup re-points the pointer), never does. Codex exports no process variable, so a Codex `clear` or `fork` is a chat of its own: name the feature again.
- A chat or a live session (an AIOSON Play tab) that named no feature never gets another session's feature from the project — the pulse's `active_feature`, or the single feature in progress in `features.md`. `feature:current` answers `ambiguous: true` with `held_by_other_chat` or `held_by_other_session`; `candidates` lists only the features in progress nobody else holds, and `hint` says what to do. `context:select` gives no feature. Use the feature the user or kickoff named. Ask only when that choice is missing.
- In the same case `workflow:status` answers `featureSlug: null` with `binding.source: "held"` and `binding.held` (the feature and its holder), and `workflow:next` stops with `workflow_feature_held` before it binds, archives or writes anything. `workflow:next . --expect-feature=<slug>` binds this session to the feature first, then routes it.
- A feature in `awaiting_validation` is parked, never replaced. The session that named it still gets it from `feature:current`, with `awaiting_validation` (how to reopen it, its report, the features in progress). When only the pulse names it and another feature is in progress, the answer is `ambiguous`, `workflow:status` suggests `choose_feature`, and `workflow:next` stops with `workflow_feature_required` until one is named. A feature the owner set aside leaves the choice with `aioson feature:triage . --pause=<slug>`.
- A terminal no host names, or a host not in the table, still reads the pulse. `live:start` sessions keep their own feature as before, ahead of the chat record.
- `pulse:update` still rewrites the pulse. When the feature it replaces is another session's, the output says so (`other_front`; `other_chat` for a chat): that session keeps its own feature. While other sessions are open the pulse also carries `open_fronts:` and an `Open fronts` status line — its `active_feature` is only the last writer. `(the session that wrote this pulse)` names the feature the writer named or its own one, never the `active_feature` it found: a writer with no feature of its own gets no such entry.
- The startup notice lists recent activity. An explicit request to continue a named feature or the next phase selects it for this conversation. A phase kickoff runs `dev:resume-data --feature=<slug> --phase=<n> --capsule --resume` and records the selection after validating the phase. A plain capsule read remains available for inspection. Preserve changes from concurrent sessions.

## Which sessions count as working here

- A live session counts while its run is `running` in this project and its state was touched in the last 12 hours. One whose harness process is gone does not: a `live:start` that launched the harness (a terminal, every AIOSON Play tab) closes the run when the harness exits (`completed` on a clean exit, `failed` otherwise), and a recorded harness pid (`child_pid` in its `state.json`) that no longer runs drops it even when `live:start` itself was killed. A session opened with `--no-launch` records no pid: it counts until `live:close`.
- A chat counts while it named a feature in the last 12 hours and was not cleared since.
- A session or chat on a feature `features.md` marks `done` or `abandoned` does not count; one on a feature with no row there (a Simple Plan) does.
- An orchestrated lane worker never counts the session that dispatched it: the lane adapter gives the worker `AIOSON_LIVE_SESSION=none`, `AIOSON_PARENT_SESSION` (that session's key, or `chat:<key>`) and `AIOSON_FEATURE` (the unit's feature), and the worker's `feature:current` answers that feature (`source: "lane"`).

## The three signals

- `implementation_changed_during_checks` now names what moved: `source_change.paths` (and `head_changed` when a commit or checkout happened) in the gate result, and the same line in the blocked message. The check itself, another chat, or another tool wrote there. Paths you did not write are the other chat's: **never revert them to make the gate pass**. Re-run when the other chat settles.
- `workflow:next` `Workflow binding mismatch` names who last wrote the pulse (`last_agent`, `active_work`, `last_updated`). On the four hosts above it only happens to a chat that named no feature: pass `--expect-feature=<your slug>`. Elsewhere, if it is the other chat, do not run `pulse:update` to take the binding back: that moves it away from the other chat in turn. Pick one of the two isolations below.
- `dev:resume-data` returns `ambiguous: true` with `open_threads` when this chat names no feature and more than one dev thread was written in the last 7 days. Ask the owner which thread this chat continues. The newest is only the last chat to write.
- After a compaction the checkpoint names the front this chat's own commands named (`Feature: <slug>`) and lists `Other fronts open in this folder` as the other chat's work. `Open fronts in this folder … named none` means this chat never named one: ask before editing.

## Rules for a chat on a shared tree

- Name your feature on every command that takes one (`--feature`, `--expect-feature`): that is what writes this chat's record. Never rely on the pulse or the project-level `dev-state.md`.
- Stage explicit paths (`git add -- <your files>`), then `commit:prepare . --staged-only`. Never `git add -A`, and never `git stash`, `git checkout -- .`, `git clean` or `git reset --hard` here: they take the other chat's uncommitted work.
- A second chat for a bounded fix: Simple Plan. Two tracked features at once, or a long test suite while the other chat edits: isolate.

## What the host shows is not who wrote

A host that diffs the tree around a shell command (Claude Code does) shows every file that changed while the command ran as that command's own edit, the other chat's edits included. A chat running a long test suite or build therefore looks like it is editing the other chat's feature when it is not. Before saying a chat took over another's work, check what it wrote itself: its own Write/Edit calls, and `git diff` against the other chat's plan.

## Isolation 1 — an own session per chat

On a host the table above does not list, launch each chat through its own live session, so the feature binding, the pulse feature and the resume belong to the session:

```
aioson live:start . --tool=<tool> --agent=<agent> --session=<name> --own-session --feature=<slug>
```

This separates the workflow binding and the resume. It does not separate the working tree: the gate block and the shared git state above still apply.

## Isolation 2 — a git worktree per chat

A worktree is a second checkout of the same repository: its own files, index, `HEAD` and `.aioson/`. aioson treats a git checkout as a project of its own, so the pulse, the binding, `feature:current` and `dev-state` of the worktree never touch the main folder's (measured: a `pulse:update` in the worktree left the main folder's pulse and `git status` unchanged).

```
git worktree add ../<project>-<name> -b work/<name>
```

Open the second chat in `../<project>-<name>`. Then:

- Use a short sibling path: deep paths hit the Windows path limit.
- Only what git tracks follows the branch. `node_modules`, `.env` and every untracked or ignored file do not: install again or link them (on Windows `mklink /J node_modules ..\<project>\node_modules`), and copy the untracked config the chat needs.
- Merge back from the main folder: `git merge work/<name>`. If `features.md` or `project-pulse.md` is tracked and both sides changed it, keep both feature rows and the main folder's pulse.
- Clean up as soon as it is merged, or it stays on the disk for good: remove the links to the dependencies, then `git worktree remove ../<project>-<name>` and `git branch -d work/<name>`. `aioson worktree:copies .` lists what is still open, and `storage:triage` offers the owner the ones left behind.
- For a look at another version of the code, not a second conversation, use `aioson worktree:copies . --open` instead: it closes by itself.

## When not to isolate

Same feature, one chat after the other: nothing to do. A single quick fix that fits a Simple Plan and a feature that does not run long checks: the Simple Plan lane plus explicit staging is enough.
