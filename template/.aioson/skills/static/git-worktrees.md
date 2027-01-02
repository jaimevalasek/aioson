# Git worktrees: a second copy of the project

> Load this before creating a worktree, for a check or for parallel work.

A worktree nobody wrote down stays on the disk after the work ends. Ask aioson for the copy: it links the dependencies, writes the copy down before it exists, and closes it when nobody needs it any more.

## A look at another version of the code

To compare with the last commit, run an older version, or prove that a partial commit builds:

```bash
aioson worktree:copies . --open --for="compare with the last commit" --at=HEAD --feature={slug}
aioson worktree:copies . --close={id}
```

- `--at` takes any commit; without it the copy has the code as it is now, uncommitted work included.
- It opens in the system's temporary folder, with `node_modules`, `vendor` or the virtual environment linked and the `.env` files copied. Never install or remove a dependency there: they are the project's own.
- Close it as soon as you have the answer. One you forget is closed a day later, or when its feature closes, and what it had changed is kept as a patch in `.aioson/runtime/copies/work/`.

## Findings corrected at the same time

That is `aioson correction:lanes`: `.aioson/docs/dev/correction-lanes.md`.

## Two conversations on two features

A worktree with a branch of its own, kept while both features move: `.aioson/docs/dev/parallel-sessions.md`, Isolation 2. It is yours to remove once its branch is merged.

## What is open

`aioson worktree:copies .` lists the copies aioson opened, with what closes each one, and the worktrees made by hand. One made by hand whose commit the project already has, unused for two days, is offered to the owner in `aioson storage:triage .`; it is never removed on its own.
