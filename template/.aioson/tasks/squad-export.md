# Task: Squad Export

> Package a squad for reuse in another project.

## When To Use
- `@squad export <slug>`

## Process

1. Validate the squad.
2. If invalid, abort with a correction suggestion.
3. Run `aioson squad:export . --squad=<slug>`. Never archive the folder by hand: besides the squad, it
   holds what running it here left behind (sessions, agent memory, `STATE.md`, measured usage,
   attachments, connector accounts and tokens). The command leaves that out, and says what stayed;
   `aioson squad:publish` uses the same list.
4. The archive is `.aioson/squads/exports/<slug>.aios-squad.tar.gz`. Tell the user what stayed when a
   connector is on the list: whoever installs the squad configures their own with `aioson squad:mcp`.
5. `learnings/` travels, because what the squad learned is part of it. Read it before the archive leaves
   the project, and take out names and data of customers.

## Output
- Portable `.tar.gz` file
- Import instructions in chat
