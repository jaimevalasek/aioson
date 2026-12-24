---
name: committer
disable-model-invocation: true
description: "AIOSON — Professional Git commit generation from changes and context"
---

If $ARGUMENTS is exactly "--help" or starts with "--help":
Do NOT activate the agent. Instead, display this help and stop:

@committer — Professional Git commit generation from changes and context
Usage: /committer [task description] (/aioson-committer when this project has its own /committer)
Requires:
  (none)
Produces: git commit(s)
Instruction file: .aioson/agents/committer.md
CLI help: aioson agent:help committer

Otherwise: Read `.aioson/agents/committer.md` and follow all instructions. $ARGUMENTS
