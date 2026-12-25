---
description: "How AIOSON Play apps should consume LLM connections, app-owned databases, Data Bindings, Global Connectors, MCPI, REST connectors, MCP tools, and ProductBridge."
scope: "global"
agents: [dev, planner, qa, tester]
task_types: [aioson-play-app, data-integration, llm-integration]
triggers: [LLM connections, DATABASE_URL, play:db, MySQL, MariaDB, PostgreSQL, data_bindings, Global Connectors, MCPI, MCP tools, ProductBridge]
---

# LLM, Data, And Bindings

## Three separate surfaces

Do not mix these:

| Surface | Owner | App does |
|---|---|---|
| LLM connections | AIOSON Play Settings | Reads injected env vars or metadata and lazy-inits clients |
| Operational app DB | The app | Reads `DATABASE_URL`, runs migrations, owns data |
| External/domain data | Play Global Connectors | Declares `data_bindings`, binds aliases, calls ProductBridge |

## LLM connections

Play manages global LLM connections in Settings:

- one API key per provider
- models validated by operation
- fallback order by operation
- capabilities such as vision/audio inferred from validated models

Apps should not store Play LLM secrets in repository files or frontend code.

Env vars Play injects at spawn (one per configured connection, since 2026-07-02):

| Play LLM connection | Injected env var |
|---|---|
| OpenAI | `OPENAI_API_KEY` |
| Claude (Anthropic) | `ANTHROPIC_API_KEY` |
| OpenRouter | `OPENROUTER_API_KEY` |
| Google Gemini | `GEMINI_API_KEY` |
| DeepSeek | `DEEPSEEK_API_KEY` |
| xAI | `XAI_API_KEY` |

Alongside the keys, Play injects **`AIOSON_LLM_CHAIN`** (since 2026-07-02): a
JSON string WITHOUT keys carrying the validated model per operation and the
fallback order the user arranged in Play Settings:

```json
{
  "exportedAt": "2026-07-02T18:00:00.000Z",
  "appScope": null,
  "configs": [
    {
      "provider": "openrouter",
      "operation": "text_generation",
      "model": "deepseek/deepseek-chat",
      "baseUrl": "https://openrouter.ai/api/v1",
      "priority": 1
    }
  ]
}
```

Expected app behavior:

- Prefer app-local explicit config only when the app intentionally lets the user override provider settings.
- Otherwise read the provider API keys injected by Play during spawn (table above).
- **Do not hardcode models.** For each operation the app needs (`text_generation`, `image_understanding`, `speech_to_text`, ...), pick the first `configs[]` entry for that operation (sorted by `priority`) whose provider has its `*_API_KEY` present, and use that entry's `model` and `baseUrl`. Fall back to app defaults only when `AIOSON_LLM_CHAIN` is absent or has no entry for the operation.
- Gemini, DeepSeek and xAI are OpenAI-compatible — reuse an OpenAI-compatible client pointed at the entry's `baseUrl`.
- Lazy-initialize LLM clients. Do not instantiate SDK clients at module load, because missing keys can crash the backend before the app can render a degraded state.
- Treat `AIOSON_LLM_CHAIN` as metadata/order only. It never contains API keys.
- Treat `aioson-models.json` or `llm-chain.json` in the app cwd as optional/legacy for installed apps, not the primary credential contract.

Injection lifecycle — env vars only exist at spawn time:

- Play injects on UI-driven spawn of an installed app AND on draft preview (`spawn_draft`), so an app under development tests with the same contract it will have once installed.
- Supervisor auto-respawn preserves the keys from the original spawn.
- A process that is already running does NOT pick up a key configured afterwards. After adding or changing a Play LLM connection, stop and reopen the app (or the draft preview).
- A backend started by hand outside Play (`npm run dev` in a terminal or agent session) receives nothing — set the key in that shell env or use app-local config for that scenario.

Troubleshooting "provider not configured" in the app UI while the Play connection exists: (1) the app process started before the key was configured — close and reopen the app; (2) the backend is running outside Play; (3) the app expects a provider the user did not configure — Play injects only the keys that exist, one env var per provider.

Recommended lazy pattern:

```ts
let client: OpenAI | null = null;

function getOpenAiClient() {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;
  client ??= new OpenAI({ apiKey });
  return client;
}
```

Supported operation names in current Play docs include:

- `text_generation`
- `code_generation`
- `image_understanding`
- `image_generation`
- `video_understanding`
- `video_generation`
- `speech_to_text`
- `text_to_speech`
- `audio_understanding`
- `realtime_voice`

## Operational database of the app

The app owns its own operational database: no database is shared between apps. For an app that needs MySQL, MariaDB or PostgreSQL, the Play keeps the server and gives each project and each installed app databases and users of its own ("Databases the Play keeps", below).

Default recommendation:

- SQLite with WAL mode for most local-first apps.
- Read `DATABASE_URL` from env with fallback to `app-config.yaml`.
- Declare supported drivers from day 1 even if only SQLite is used.

`app-config.yaml` pattern:

```yaml
database:
  default_url: "sqlite://./data/app.db?mode=rwc"
  supported_drivers: ["sqlite", "postgres"]
  sqlite_pragmas:
    journal_mode: "WAL"
    synchronous: "NORMAL"
    busy_timeout: 5000
```

App code pattern:

```ts
const url = process.env.DATABASE_URL ?? config.database.default_url;
const driver = url.startsWith("postgres://") ? "postgres" : "sqlite";
const db = await connect(url, driver);

if (driver === "sqlite") {
  await db.exec("PRAGMA journal_mode=WAL");
  await db.exec("PRAGMA synchronous=NORMAL");
  await db.exec("PRAGMA busy_timeout=5000");
}
```

Only move beyond SQLite when there is an objective need, such as:

- persistent `SQLITE_BUSY` after WAL and `busy_timeout`
- `pgvector`
- serious JSONB indexing
- full-text ranking beyond SQLite FTS5
- multiple app processes writing to the same database
- pre-existing customer Postgres infrastructure
- multi-device sync or online-first architecture

Or when the person asks for MySQL, MariaDB or PostgreSQL: then it is their decision, not a question to reopen.

### Databases the Play keeps

The Play installs and runs MySQL, MariaDB and PostgreSQL on the computer. Never send a person, or yourself, to XAMPP, Laragon, WAMP, Docker or a system service for an app of the Play.

**A project being built, in an AI session of the Play** (`AIOSON_PLAY` is set). `AIOSON_PLAY_DATABASES` is a file with the engines, their versions and states, and the databases the project already has.

```bash
aioson play:db status                  # engines and the project's databases, as they are now
aioson play:db create --engine=mysql   # or mariadb, or postgresql: the first databases of the project
aioson play:db switch --engine=mysql   # another engine; the databases of the current one are kept
aioson play:db reset --target=dev      # or test, or shadow: empty, with the same address
aioson play:db backup                  # a copy of the development database; `backups` lists them
aioson play:db restore --id=<copy>     # brings one back
aioson play:db temp --name=one         # one more test database, for parallel tests; --remove erases it
aioson play:db remove --engine=mysql   # the databases of the project in that engine, never the engine
```

- None of them needs a question first: the development databases of the project are yours to test with. Do what the answer says, and run a command again when in doubt: asking twice changes nothing.
- `create` never changes the engine; it answers `other_engine` and `switch` does it. A project has at most one set for each engine and uses one. `switch` writes the address only after the new databases answer, converts no data, and gives a kept set back as it was: check for migrations it missed, and restart the app and the tests you left running.
- Before development data goes, in `reset`, `remove` or `restore`, the Play keeps a copy, for up to 30 days, and tells the owner. Erase through these commands, not through SQL: only they keep the copy. `owner_only` means that the owner does not let the AI erase data of this project: say what you need and wait.
- To start over, `reset --target=dev` and then the migrations (`prisma migrate deploy` or `migrate dev`, `php artisan migrate`). `prisma migrate reset` is not needed: when it asks an AI for the consent of the person, only the person answers it.
- `temp --name=one` gives `<test database>_one`, opened by the user and the password of `.env.test`: change only the name in the address. In MySQL and MariaDB that user also creates and drops databases with that prefix by SQL; in PostgreSQL it creates schemas. The Play erases what is left after 24 hours with nobody connected.
- The Play creates `<name>_dev` for development, `<name>_dev_test` only for the tests and `<name>_dev_shadow`, auxiliary for migrations, with a user that reaches nothing else.
- It writes `DATABASE_URL` and `SHADOW_DATABASE_URL` to `.env` and the test address to `.env.test`, both out of git. Read the variable; never copy the address, print the password or use a `VITE_*` / `NEXT_PUBLIC_*` name for it.
- Migrations run with that user, never as administrator. In Prisma, point `shadowDatabaseUrl` at `SHADOW_DATABASE_URL`.
- Laravel gets its own format: the `DB_*` variables in `.env`, and the test database in `.env.testing`, which Laravel reads in place of `.env`. Create the Laravel project first, then ask for the database, then run `php artisan migrate`.
- The Play turns an installed engine on when you ask for something. Installing one waits for the owner: the answer has the cause, the owner gets the button in the Play, and you wait. Never install or turn on another way.
- Outside the Play, or in a Play without a command (`play_outdated`), it says so and does nothing. Then ask the owner to update the Play, or to use the "Banco" tab of the project in it.

**An installed app.** The owner gives it a database in the Play ("Bancos"), separate from the one of the project even when the names match, and the Play hands `DATABASE_URL` to the backend process at start. Development data never goes to the installed app.

## External data through Data Bindings

External domain data belongs to Play Global Connectors, not to app-specific connection UIs.

The app declares slots in `app-config.yaml`:

```yaml
data_bindings:
  - id: "busca-produtos"
    description: "Busca produtos no catalogo por nome ou principio ativo"
    accepted_types: ["mcpi", "api", "mcp"]
    required_params:
      - "search"

  - id: "webhook-pedido"
    description: "Notifica sistema externo quando um pedido e confirmado"
    accepted_types: ["api"]
    required_params:
      - "pedido_json"
```

Fields:

| Field | Meaning |
|---|---|
| `id` | Slot slug. Also the binding alias. Prefer kebab-case. |
| `description` | Human-readable text for the app/admin UI. |
| `accepted_types` | Canonical array: `mcpi`, `api`, `mcp`. |
| `required_params` | Placeholder names expected by the connector. |

`expected_type` is legacy. Prefer `accepted_types` in new apps.

## What Play owns

Play Settings owns:

- Database Connections
- Data Connectors
- credential/keyring storage for connector auth
- connector validation status
- global admin view of App Data Sources

For MCPI connectors, only validated Database Connections should be selectable when the driver supports validation.

## What the app owns

The app should expose a "Fontes de Dados" or equivalent in-app view when it has `data_bindings`.

The app consumes ProductBridge:

```ts
const PLAY_BASE = import.meta.env.VITE_AIOSON_PLAY_URL || "http://localhost:5180";
const APP_SLUG = import.meta.env.VITE_AIOSON_APP_SLUG || "meu-app";

const connectors = await fetch(`${PLAY_BASE}/api/connectors?type=mcpi`).then(r => r.json());
const bindings = await fetch(`${PLAY_BASE}/api/bindings/${APP_SLUG}`).then(r => r.json());

await fetch(`${PLAY_BASE}/api/bindings/${APP_SLUG}`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    connector_id: "<uuid-do-connector>",
    alias: "busca-produtos"
  })
});
```

## Executing connectors

After binding, execute through ProductBridge by alias. The SAME endpoint runs
all three connector types (`mcpi`, `api`, `mcp`) — Play routes by the
connector's type (since 2026-07-02):

```http
POST http://localhost:5180/api/mcp/execute
Content-Type: application/json

{
  "alias": "busca-produtos",
  "params": {
    "search": "dipirona"
  },
  "tool": "tool-name"
}
```

`tool` is optional and only used for `mcp` connectors that expose more than
one tool (a server with exactly one tool needs no `tool` field).

Response shape is the same for all types:
`{ "data": <json>, "error": null | "message", "duration_ms": <n> }`.

What each type does:

- `mcpi` — runs the query template on the TARGET database of the Play
  Database Connection (credentials from Play's keyring), `{{param}}` becomes a
  prepared-statement bind. Drivers: postgresql, mysql, sqlite.
- `api` — HTTP request to the connector URL: `{{param}}` interpolated into the
  URL (percent-encoded); leftover params become query string (GET/DELETE) or a
  JSON body (POST/PUT); auth headers from Play's keyring are applied.
- `mcp` — LOCAL stdio MCP server: Play spawns the connector command, performs
  the JSON-RPC handshake (initialize → tools/list → tools/call) and returns
  the tool result. Spawn per call, 60s timeout.

MCP scope today: local stdio servers only (auth via the command's own
env/args — no OAuth involved). REMOTE MCP servers over HTTP, which use OAuth
2.1 per the MCP spec, are NOT supported yet — do not fake them with manual
headers; treat that binding as unavailable and degrade.

## Degraded state

If a declared binding is absent:

- Do not crash.
- Show a clear degraded state.
- Link the user to the app's data-source binding UI when possible.
- For non-optional connectors, block only the affected workflow, not the whole app unless the app cannot function.

Boot check:

```ts
async function getMissingBindings(appSlug: string) {
  const playBase = import.meta.env.VITE_AIOSON_PLAY_URL || "http://localhost:5180";
  const bindings = await fetch(`${playBase}/api/bindings/${appSlug}`).then(r => r.json());
  const activeAliases = new Set(bindings.map((b: { alias: string }) => b.alias));
  return declaredBindings.filter(binding => !activeAliases.has(binding.id));
}
```

## LLM tool injection

Global Connectors are only useful to the LLM after they are bound to the app. Play can generate tool metadata from bindings, and the sidecar/orchestrator can use it in LLM payloads.

Agent rule:

- Keep connector names and descriptions accurate.
- Do not advertise tools/endpoints that are not implemented.
- Use prepared statements or connector-side parameterization for MCPI. The LLM must not assemble raw SQL.

## Source docs

Canonical sources:

- `app-data-bindings.md`
- `app-database-choice.md`
- `integration-manual.md`
- `ai-app-integration.md`
- `platform-architecture.md`
