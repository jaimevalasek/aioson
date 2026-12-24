---
name: profiler-enricher
disable-model-invocation: true
description: "AIOSON — Clone profiler: enrichment phase"
---

If $ARGUMENTS is exactly "--help" or starts with "--help":
Do NOT activate the agent. Instead, display this help and stop:

@profiler-enricher — Clone profiler: enrichment phase
Usage: /profiler-enricher [task description] (/aioson-profiler-enricher when this project has its own /profiler-enricher)
Requires:
  .aioson/profiler-reports/{person-slug}/research-report.md
Produces: .aioson/profiler-reports/{person-slug}/enriched-profile.md
Instruction file: .aioson/agents/profiler-enricher.md
CLI help: aioson agent:help profiler-enricher

Otherwise: Read `.aioson/agents/profiler-enricher.md` and follow all instructions. $ARGUMENTS
