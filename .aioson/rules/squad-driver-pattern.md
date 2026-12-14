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

class GreetingService {
  async respond(message, values) {
    const agent = bundle.agents.find((a) => a.id === 'greeting')
    const reply = await llm.call({
      model: MODEL_BY_TIER[agent.modelTier],      // the tier the squad declared picks the model
      system: agent.system,                       // static: identical on every call, so the provider can cache it
      user: fill(message, values, agent.variables) // per-call text goes last
    })
    usage.record('greeting', reply.usage)         // input, output and cached tokens per call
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

**`@dev`:** never write inline prompts. If a task requires creating/modifying files in `.aioson/squads/` — stop and redirect to `@squad`. The driver maps `modelTier` to a model, sends the static system prompt unchanged and first so the provider can cache it, fills only the declared markers, and records the provider's usage per call. Add `aioson squad:runtime . --squad=<slug> --check` to the project's checks: it exits 1 when the bundle is older than the package.

**`@squad`:** read `implementation-plan` and `prd` before asking anything — context is already in artifacts. Recompile the bundle after every change to a runtime agent (`.aioson/docs/squad/runtime-agents.md`).

**`@qa`:** verify:
- [ ] Squad services are drivers (load the bundle, never embed prompts)
- [ ] No agent prompt is hardcoded in application code
- [ ] `.aioson/squads/` was not modified by `@dev`
- [ ] `aioson squad:runtime . --squad=<slug> --check` exits 0
- [ ] The model of each call follows the agent's `modelTier`, and usage is recorded per call
