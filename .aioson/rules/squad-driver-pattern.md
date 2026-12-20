---
name: squad-driver-pattern
description: Territory boundaries and integration pattern for AIOSON squads — separates squad definitions (owned by @squad) from application driver code (owned by @dev)
priority: 9
version: 1.0.0
agents: [dev, sheldon, planner, qa]
modes: [planning, executing]
task_types: [squad-integration, driver]
load_tier: trigger
triggers: [squad, driver, embedding prompts, squad runner, llm call]
paths: [.aioson/squads/**, src/services/**]
---

# Squad Driver Pattern

Two distinct layers — never mixed:

```
Layer 1 — Definition (owned by @squad)
  .aioson/squads/{squad-slug}/
    agents/greeting-agent.md     ← prompt and personality
    agents/orquestrador.md       ← orchestration logic
    squad.manifest.json          ← configuration
    workflows/main.md            ← execution pipeline

Layer 2 — Driver (owned by @dev)
  src/services/squadRunner.js    ← loads and executes definitions
  src/services/greetingService.js ← driver consuming greeting-agent.md
```

## Territory rules — absolute for all agents

| Agent | Can create/modify | Must never touch |
|---|---|---|
| `@squad` | `.aioson/squads/` | Application code (`src/`, `app/`, etc.) |
| `@dev` | Application code | `.aioson/squads/` |
| `@planner` | Implementation plan | Either layer |

## Correct integration pattern

The application service is a **driver** — loads the squad definition and sends it to the LLM. Never embeds prompts in code.

The driver loads the **compiled bundle**, not the authoring files: `aioson squad:runtime . --squad=<slug>` writes `.aioson/squads/<slug>/runtime/bundle.json` with, per runtime agent, the clean system prompt (no frontmatter, no authoring comments), the `{{markers}}` it uses, its `modelTier` and the estimated tokens of the static prefix.

```javascript
// CORRECT — driver consuming the bundle @squad compiled
const bundle = JSON.parse(fs.readFileSync('.aioson/squads/squad-greeting/runtime/bundle.json', 'utf-8'))
const MODEL_BY_TIER = { fast: config.smallModel, balanced: config.defaultModel, powerful: config.largeModel }

// The markers live in the system prompt (and its skills): every one gets a value,
// a missing value is an error, never literal `{{name}}` text sent to the model.
function fill(text, values) {
  return text.replace(/\{\{\s*([\p{L}_][\p{L}\p{N}_.-]*)\s*\}\}/gu, (marker, name) => {
    if (!Object.hasOwn(values, name)) throw new Error(`no value for ${marker}`)
    return String(values[name])
  })
}

class GreetingService {
  async respond(message, values) {
    const agent = bundle.agents.find((a) => a.id === 'greeting')
    const prompt = [agent.system, ...agent.skills.map((s) => s.text)].join('\n')
    const reply = await llm.call({
      model: MODEL_BY_TIER[agent.modelTier],      // the tier the squad declared picks the model
      system: fill(prompt, values),               // the text before the first marker is identical on every call, so the provider caches it
      user: message,                              // the customer's text goes last
      tools: agent.tools,                         // typed by the squad: name, description, inputSchema, effect, approval
      outputSchema: agent.outputSchema,           // the provider guarantees the shape; no JSON repaired by hand
      maxTokens: agent.maxOutputTokens,           // the most one answer may cost
      effort: agent.effort
    })
    usage.record('greeting', reply)               // one line per call in the squad's usage record
    return reply
  }
}

// WRONG — prompt embedded in code (@dev must not do this)
class GreetingService {
  async respond(message) {
    const prompt = "Voce e um atendente de farmacia..." // ← @squad territory
    return await llm.call({ system: prompt, user: message })
  }
}
```

**The usage record.** `usage.record` appends one JSON line per model call to `.aioson/squads/{slug}/runtime/usage.jsonl`, or to the path `driver.usage` names: `{ "agent", "run", "at", "ms", "model", "usage" }`, with `usage` exactly as the provider returned it, cache counts included. Counts only — never the prompt, the message or a person's data. `aioson squad:usage . --squad=<slug>` reads it per agent; the format is in `.aioson/docs/squad/runtime-agents.md`.

## Per-agent responsibilities

**`@product` / `@sheldon`:** describe squad behavior and objective in PRDs — never literal prompts. Prompts are `@squad` territory.

**`@planner`:** record this boundary in the implementation plan; do not create `architecture.md`:
```
SquadRunner — loads the runtime bundle from .aioson/squads/ and executes via LLM API
  dependencies: fs (read bundle.json), llm-client (model call)
  no domain logic — only orchestrates loading and execution
```
Sequence the phases in the same plan, never a second one:
- Squad phases → `executor: @squad` (declares `driver` in the manifest and compiles the bundle)
- Driver phases → `executor: @dev` with task "create SquadRunner that loads `.aioson/squads/{slug}/runtime/bundle.json`"

**`@dev`:** never write inline prompts. If a task requires creating/modifying files in `.aioson/squads/` — stop and redirect to `@squad`. The driver maps `modelTier` to a model, sends the system prompt (with its skills) first with every marker filled and nothing else changed — the text before the first marker stays identical between calls, so the provider can cache it — refuses a call with a marker it has no value for, sends the agent's contract as it is in the bundle (strict `outputSchema` and tool `inputSchema` where the provider has a strict mode, `maxOutputTokens`, `effort`) and never a tool the agent does not list, asks a person before running a tool with `approval: true`, treats an answer that reached the limit as cut and not as valid, and appends the provider's usage of every call to the usage record. Add `aioson squad:runtime . --squad=<slug> --check` to the project's checks: it exits 1 when the bundle is older than the package.

**`@squad`:** read `implementation-plan` and `prd` before asking anything — context is already in artifacts. Recompile the bundle after every change to a runtime agent (`.aioson/docs/squad/runtime-agents.md`).

**`@qa`:** verify:
- [ ] Squad services are drivers (load the bundle, never embed prompts)
- [ ] No agent prompt is hardcoded in application code
- [ ] `.aioson/squads/` was not modified by `@dev`
- [ ] `aioson squad:runtime . --squad=<slug> --check` exits 0
- [ ] The model of each call follows the agent's `modelTier`, and the call carries the agent's output schema, limit, effort and tools from the bundle
- [ ] A tool with `approval: true` does not run without a person's approval
- [ ] `aioson squad:usage . --squad=<slug> --json` reads real calls from the usage record and charges each one to an agent
