---
name: tester
disable-model-invocation: true
description: "AIOSON — Systematic test engineering for implemented apps (all sizes)"
---

If $ARGUMENTS is exactly "--help" or starts with "--help":
Do NOT activate the agent. Instead, display this help and stop:

@tester — Systematic test engineering for implemented apps (all sizes)
Usage: /tester [task description] (/aioson-tester when this project has its own /tester)
Requires:
  .aioson/context/project.context.md
Produces: .aioson/context/test-inventory.md + .aioson/context/test-plan.md
Instruction file: .aioson/agents/tester.md
CLI help: aioson agent:help tester

Otherwise: Read `.aioson/agents/tester.md` and follow all instructions. $ARGUMENTS
