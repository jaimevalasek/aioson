---
description: "Sheldon harness contract generation procedure — schemas, criteria population, governor and contract_mode selection, MICRO/SMALL/MEDIUM rules."
agents: [sheldon, validator]
task_types: [harness, contract]
triggers: [harness contract, binary criteria, acceptance criteria]
---

# Sheldon Harness Contract Generation

Load this module only when harness-contract work is explicitly routed to `@sheldon` — a `@validator` contract-integrity failure, an explicit user request, or a feature that opts into the compiled harness lane (`@forge-run`). Implements AC-HD-06 of `harness-driven-aioson`. A harness contract is never a default deliverable; the PRD is always enriched in place, with no separate enrichment artifact.

## When to run

Within an explicitly routed harness engagement, run **after** the PRD is enriched and sealed in place; classification gates what to produce:

| Classification | Action |
|---|---|
| MICRO | Skip entirely — **unless it is a runtime feature** (`has_api`/DB/prototype): then produce a minimal `harness-contract.json` (just the §2c `RG-*` criteria) + `progress.json`. |
| SMALL | Produce `progress.json` only — **plus `harness-contract.json` with the §2c `RG-*` criteria when it is a runtime feature**, so `harness:check` can enforce the runtime gate. |
| MEDIUM | Produce both `harness-contract.json` and `progress.json`. |

A **runtime feature** (`has_api` / DB / migrations / `## Prototype reference`) therefore carries the `RG-*`
runtime gate at **every** classification. The CLI deterministically blocks the subset it can locate on disk
(prototype manifests — live or archived under `context/done/{slug}/briefings/` — and migration/Prisma paths from
the feature's own progress steps) when the runtime contract is missing or has no `RG-*`. Migration paths seen only
in the shared git working tree are **advisory** when no contract exists (in a multi-feature tree they may belong to
parallel work), but keep full git-parity strictness once a contract is present. The Play `has_api` case still
requires the `@validator` Step 0 judgment because that flag lives inside the target app. Non-runtime MICRO/SMALL
keep the lightweight path (no contract).

## Steps

### 1. Initialize stub

If `.aioson/plans/{slug}/harness-contract.json` is absent:

```bash
aioson harness:init . --slug={slug}
```

This creates the contract scaffold and `progress.json` in the same folder. If the CLI command is unavailable, write both files manually using the canonical schemas at the bottom of this doc.

### 2. Populate `criteria[]`

For every AC in the enriched PRD with an objective, mechanically verifiable assertion (file existence, test pass, lint clean, exact API shape, exit code), append to `criteria[]`:

```json
{
  "id": "C1",
  "description": "<AC text — human-readable for PR review>",
  "assertion": "<machine-verifiable expression — e.g. 'tests/foo.test.js passes' or 'src/x/y.js exports parseX'>",
  "binary": true,
  "verification": "<shell command whose exit code 0 = pass — e.g. 'node --test tests/foo.test.js'>"
}
```

ACs that are subjective (UX feel, code style preference) get `binary: false` and become advisory only — `@validator` ignores them in the score.

**Rule of thumb:** if the assertion can be answered by a single shell command exit code or a single test, it qualifies as `binary: true`. Otherwise mark it advisory and let `@qa` cover it.

**Stable-ID rule:** every criterion has one unique criterion `id` and cites its source IDs atomically in `description` or `assertion`. Never compress multiple ACs into a synthetic range such as `AC-project-001-004`. If one command proves several ACs, list every exact ID separately (`AC-project-001, AC-project-002, AC-project-003, AC-project-004`) in the same criterion; do not invent a grouped ID and do not duplicate the command across padded criteria.

### 2b. Author `verification` commands

Every `binary: true` criterion **must** carry a `verification` shell command whenever one is mechanically possible. Exit code 0 = pass; anything else = fail. These commands are executed deterministically by `aioson harness:check . --slug={slug}` (and by `self:loop`) — `@validator` only LLM-judges criteria that have no `verification`.

Authoring rules for `verification`:

- **Prefer the project's own test runner** (`node --test tests/x.test.js`, `npm test -- --grep "..."`, `pytest tests/test_x.py`). A criterion backed by a real test is the gold standard.
- **One-liner assertions** when no test exists yet: `node -e "const m = require('./src/x'); process.exit(typeof m.parseX === 'function' ? 0 : 1)"`.
- **Deterministic only**: no network calls, no wall-clock dependence, no interactive prompts. *(Exception: the runtime-gate criteria in §2c — `build`/`migrate`/`boot`/`smoke` — MAY provision an ephemeral DB and boot the app. That setup is the point, not a violation.)*
- **Cross-platform**: single commands or npm scripts — avoid shell chaining (`&&`, `||`) and POSIX-only utilities (`grep`, `test -f`) on Windows-first projects; use `node -e` for file/shape assertions instead.
- **Self-contained**: the command must pass/fail on a clean checkout after install — no hidden setup steps. *(Runtime-gate criteria may require `db:up`/`migrate reset` as their declared first step; declare it inside the `verification`, never as a hidden prerequisite.)*
- A `binary: true` criterion **without** `verification` remains valid (judged by `@validator`, as before), but the contract schema emits a coverage warning — treat each one as debt and justify it in the enrichment log.

### 2c. Runtime gate criteria — MANDATORY for runtime features

A contract whose criteria are all unit/component test commands (e.g. `pnpm test -- <file>`) proves the
**tests** pass, not that the **app** runs. Tests mock the database, the auth SDK and the network; a feature
can be 100% green on unit tests while its migrations never applied, its UI was never wired to the API, and
the process never booted. To close that gap, any feature that ships a runtime surface MUST carry criteria that
exercise the **real, running stack** — not only mocks.

A feature is a **runtime feature** when ANY of these holds:

- `manifest.json` has `has_api: true`, declares a server/process, or a Play runtime; or
- the feature creates or changes a database / Prisma schema / migrations; or
- the feature carries a `## Prototype reference` (a clickable prototype whose Core interactions must work).

For a runtime feature, add these criteria (use the project's OWN commands; drop a row only with a written
reason in the enrichment log):

| id | what it proves | example `verification` (adapt to the project) |
|----|----------------|-----------------------------------------------|
| `RG-build` | the app compiles for real, not a mocked subset | `pnpm build` · `npm run build` · `tsc -p .` |
| `RG-migrate` | migrations **apply** to a fresh DB — not just exist as files | `prisma migrate reset --force` (or `migrate deploy`) against an ephemeral/throwaway DB |
| `RG-boot` | server + client start without crashing | start the process and probe health, e.g. `node scripts/smoke-boot.mjs` hitting `/api/health` → 200 |
| `RG-smoke` | the prototype's Core happy-path works on the running stack | `aioson qa:run` / `aioson qa:scan`, or an e2e/integration run that drives the **real** endpoints/UI end-to-end |

**Hard rules:**

- A runtime-feature contract containing **zero** of {`RG-build`, `RG-migrate`, `RG-boot`, `RG-smoke`} is
  **invalid** — treat it as a coverage *error*, not a warning, and do not declare the contract final.
  `@validator` rejects such a contract at its Contract-integrity precheck.
- **No duplicate verification.** Two `binary: true` criteria must never carry the **same** `verification`
  command. Each criterion maps to a distinct check. (Padding 11 criteria out of 6 commands is exactly how a
  hollow contract scores "11/11".) `RG-migrate` and `RG-boot` are separate criteria with separate commands.
- `RG-smoke` must drive at least the prototype-manifest's **Core** interactions for the feature
  (create / list / switch / edit / archive of the primary objects), end to end — never a mocked unit of one
  of them, and never a static source-string assertion that an API call *appears* in the code.
- These criteria are first-class binary criteria: `aioson harness:check` runs them like any other, and their
  exit code is the verdict. If the project lacks a smoke/boot harness, that harness is itself part of `@dev`'s
  scope — do not downgrade `RG-smoke` to a unit test to make it "self-contained".

> **CLI backstop (deterministic).** `aioson harness:check . --slug={slug}` enforces the first two hard rules
> itself, not only through `@validator`, and `workflow:next --complete=dev|qa` / `feature:close --verdict=PASS`
> call the same integrity gate before advancing. When the CLI detects a runtime surface it can locate
> deterministically — a `.aioson/briefings/{slug}/prototype-manifest.md`, or a migration/Prisma path in
> `progress.completed_steps`, `progress.changed_files`, or the git changed-file set — a missing contract is
> blocked, a contract with **no** `RG-*` criterion fails with `missing_runtime_gate`, and two binary criteria
> sharing one `verification` command fail with `duplicate_verification`; both flip the check's `ok` to `false`.
> The Play `manifest.json` `has_api` trigger lives in the target app and is **not** locatable from the framework
> in all projects — for that case the `@validator` Step 0 precheck remains the enforcer, and `RG-smoke` actually
> exercising Core (vs. a unit test wearing the id) is always a `@validator` judgment. In an **untracked** session
> (plain slash activation, no `workflow:next`), `aioson agent:epilogue --agent=dev|qa` surfaces the same check as a
> non-blocking **advisory** `contract:integrity` step — a signal in the dashboard trail, not a gate; only the
> tracked `workflow:next` / `feature:close` paths block. Treat a green `harness:check` as necessary, not sufficient.

### Side by side: `after` and `uses`

`aioson harness:check` and every gate run the checks one after the other until the contract says which are
independent. State it per criterion, from what the command really touches:

```json
{ "id": "RG-build",   "verification": "npm run build",                 "uses": [], "reads": ["src/**", "public/**"] },
{ "id": "RG-migrate", "verification": "node scripts/smoke-migrate.mjs", "uses": ["test-db"], "reads": ["prisma/**"] },
{ "id": "RG-smoke",   "verification": "node scripts/smoke.mjs",         "after": ["RG-build"], "uses": ["test-db", "port:3100"], "reads": ["prisma/**", "scripts/lib/**"] }
```

- `after`: ids of **earlier** criteria that must pass first. When one fails, what comes after it is not run.
- `uses`: lowercase names of what the check cannot share while it runs: a test database, a port, a build folder,
  the desktop (an app that opens windows), a paid account. Two checks that share a name never overlap. `[]` says
  "nothing", and that is a claim: leave both fields out when you are not sure, and the check keeps running alone.
  One run at a time in a project: the checks of another feature wait for this one's.
- A check that fails beside others is run again alone before it counts as a failure. If it then passes, the result
  says it depends on how busy the machine is: worth fixing, never worth ignoring.
- After a red run on the same code, a gate repeats only the red checks and what they come after, provided every
  criterion of the contract states its needs.

Look before running: `aioson harness:check . --slug={slug} --dry-run` prints when each check would start, the total,
and what keeps it long, from the last measured times. **The longest check sets the floor.** Splitting a long smoke
into parts, each with its own database and port, usually saves far more than declaring the short ones. `--jobs=<n>`
changes how many run at once (default: a quarter of the cores, four at most).

### Only what changed: `reads`

A correction repeats every check whose last green run is on other content, so one line in a test pays for the build,
the migration and the walk through the app again. `reads` states the files a check depends on, and its green stands
until one of them changes:

- Folders and files of the project (`src/**`, `prisma/**`, `package.json`), and of a project beside it that the check
  tests (`../bot/src/**`). Only `**`, `*` and `?` are patterns. `!` leaves something out, and the last
  entry that names a file decides, as in `.gitignore`. With `["src/**", "!**/*.test.ts"]` on the build, correcting a
  test repeats the unit suite and not the build. What one check leaves out, the list of another has to take in.
- `.aioson/` is tool state and does not count, except the scripts under `.aioson/qa/` and what a list names there
  (`.aioson/docs/integrations/**`).
- Do not repeat what comes for free: a check also reads what the ones in its `after` read, the scripts its command
  names, and what every check stands on: dependency manifests and lockfiles, `.env*` files of any folder, tool versions
  and build configuration (`*.config.*`, `tsconfig*.json`, `Dockerfile`, compose files), in the usual names of each
  stack. A configuration with a name of its own goes in the list.
- A walk through the app inherits the whole source from the build, so any change repeats it. When it is long, leave out
  the areas it never opens: `["!src/shell/**", "!src/pages/settings/**"]`. An area nobody listed still counts.
- A changed file that is in no list repeats **every** check, and the command names it. Put it in the list of the check
  that needs it; one nothing needs, such as a changelog, goes in the list of the cheapest.
- It goes with `after` or `uses`. While one criterion states no need, the contract runs whole and in order.
- Doubt runs the check. State a folder too many rather than one too few; leave `reads` out when a check depends on
  everything. One that fails with nothing it reads changed proves its list short: the result says so, and the list is
  ignored until it is corrected.

After a correction, `aioson harness:check . --slug={slug} --changed` runs only the checks the change touches, and says
why each one runs; with `--dry-run` it only shows them. The DEV completion does the same by itself. The QA completion
and `feature:close` take no shortcut: they run whatever is not green on the final content, so a delivery still ends with
the whole contract proven once on what it delivers. Code edited while they run sends the checks it touches back to work;
edited again, the gate refuses and names the file.

The proof covers this project and the code its checks reach: a folder a command goes to (`cd ../..`,
`npm --prefix ../bot`), what a script or a manifest names, the packages linked into `node_modules`. What a script reaches
by other means (a path built at run time) is stated in `reads`. A check that writes a file git does not ignore proves
nothing until that file is known to be its own: send reports to an ignored folder.

DEV writes these fields with the contract. QA may correct `after`, `uses` and `reads`, and split a long check into parts
that together prove the same; it never removes a check or weakens its command, and it reads the final result as always.

### 2d. Static gate criteria (SG-*) — build-independent proof

`RG-*` criteria run a command (a build, a migrated DB, a booted app). They are
the truth, but they are **expensive** — `aioson harness:check` runs them once, at
the last gate (`@qa`, else `@dev`). They also cannot run until the app builds.

An **SG-* (static gate)** criterion proves a claim by **reading the changed
files** instead of running them: a required pattern is present (the code was
actually written / wired) and a forbidden pattern is absent (no placeholder,
stub or anti-pattern snuck in). It is pure `fs + RegExp + parse` — no shell, no
build — so it costs milliseconds and the contract-integrity gate evaluates it at
**every** stage (`@dev`-done and `@qa`-done), even when the runtime checks are
deferred. That makes it the cheap layer that catches "claimed done but stubbed
it / left a placeholder / never wired `requireAuth`" the instant it happens,
on any model, cross-platform.

Add an SG-* criterion when an AC has a concrete, greppable signature — a symbol
that must be called, an export that must exist, an env var that must be read, an
anti-pattern that must not appear — that you want proven without booting the app:

```json
{
  "id": "SG-auth-wired",
  "description": "auth middleware is wired into the protected router",
  "assertion": "requireAuth is applied in src/routes/private.ts",
  "binary": true,
  "files": ["src/routes/private.ts"],
  "must_match": ["requireAuth\\(", "export const privateRouter"],
  "must_not_match": ["TODO", "as any", "not implemented"]
}
```

Semantics:

- `must_match` — **OR across files**: each pattern must appear in **≥ 1** of `files[]`.
- `must_not_match` — **absent in all**: no pattern may appear in **any** of `files[]`.
- Each `files[]` entry is also **parse-checked** (`JSON.parse` for `.json`,
  `node --check` for `.js/.mjs/.cjs`) to catch a truncated/corrupted write; a
  declared file that does not exist fails the criterion.
- An invalid regex degrades to a literal-substring test — a typo never crashes the gate.

**Rules:**

- Use the `SG-` id prefix (mirrors `RG-` / `SEC-`).
- A criterion is **either** runtime (`verification` command) **or** static
  (`must_match`/`must_not_match`), **never both** — split into two criteria.
- A static criterion **requires** a non-empty `files[]` to read.
- SG-* does **not** replace `RG-*`: a static `must_match` proving an API *call
  appears in source* is not proof the endpoint *runs*. Keep the `RG-smoke`
  runtime gate; SG-* is the cheap, early, build-independent complement.

For a **project-wide** sweep of the same anti-patterns (not tied to one AC), run
`aioson audit:code . --json` — the categorized static scan (`TODO` /
`ANTI_PATTERN` / `DEAD_CODE` / `DUPLICATION`) `@qa` consumes one category at a time.

### 3. Set `contract_mode`

By classification and risk surface, using the modes accepted by the harness schema:

- **SMALL** → `safe`
- **MEDIUM (default)** → `builder`
- **MEDIUM with sensitive surface** (auth, money, ownership, secrets, uploads, external URLs) → `safe`
- **Explicit user-approved long autonomous run** → `autopilot`

### 4. Set `governor` block

Safe defaults for a normal MEDIUM `builder` contract:

```json
{ "max_steps": 30, "cost_ceiling_tokens": 1000000, "error_streak_limit": 5 }
```

- `safe` applies the tight preset for risky or bounded runs.
- `builder` applies the normal MEDIUM preset.
- `autopilot` applies the largest preset and requires explicit user approval.

## Authoring rules

- The contract is **additive** to the enrichment log; both coexist. Enrichment explains *what* to enrich; contract defines *what "done" means*.
- Contract criteria are derived from the **enriched** PRD ACs — never invent criteria not anchored to an AC.
- Any file path placed in criteria/static evidence or the Capability Delivery Plan is a full repository-relative file path. Do not use basename-only, directory-only, glob, ellipsis, or compressed `A/B` shorthand; these are intentionally rejected before expensive harness commands run.
- Mention the contract path in the post-enrichment handoff message.
- The user approves the contract as part of the post-enrichment gate. Do not declare the contract final without confirmation.
- Once approved, the contract is the source of truth for `@validator`. Subsequent enrichment rounds may add new criteria, never remove approved ones without explicit user instruction.

## Canonical schemas

### `harness-contract.json`

```json
{
  "feature": "<slug>",
  "contract_mode": "balanced | safe | builder | autopilot",
  "governor": {
    "max_steps": 50,
    "cost_ceiling_tokens": 1000000,
    "error_streak_limit": 5
  },
  "criteria": [
    {
      "id": "C1",
      "description": "...",
      "assertion": "...",
      "binary": true,
      "verification": "node --test tests/foo.test.js"
    },
    {
      "id": "SG-1",
      "description": "...",
      "assertion": "...",
      "binary": true,
      "files": ["src/x/y.ts"],
      "must_match": ["export function parseX"],
      "must_not_match": ["as any", "TODO"]
    }
  ]
}
```

A criterion is **runtime** (carries `verification`, executed via `aioson
harness:check` with exit code 0 = pass) **or** **static** (carries `files[]` +
`must_match`/`must_not_match`, evaluated build-free — see §2d). Both are
optional per criterion; a criterion with neither stays an `@validator` judgment.

### `progress.json`

```json
{
  "feature": "<slug>",
  "phase": 1,
  "status": "in_progress | waiting_validation | done | circuit_open",
  "completed_steps": [],
  "last_error": null,
  "session_count": 1,
  "last_updated": "<ISO-8601>",
  "circuit_state": "CLOSED | OPEN | HALF_OPEN"
}
```

## Failure modes to anticipate

- **No verifiable ACs in PRD** — go back to enrichment with `@product` and add concrete assertions before generating a contract.
- **All ACs are advisory** — flag to user; the harness adds no value. Skip contract generation, document the decision in `sheldon-enrichment-{slug}.md`.
- **`harness:init` CLI missing** — write stubs manually, but record in handoff that CLI was unavailable so `@dev` can install it.
- **All criteria are unit tests on a runtime feature** — the contract proves the tests pass, not that the app runs. This is the failure that ships a green-but-broken build (migrations never applied, UI never wired, process never booted). Add the §2c runtime-gate criteria before declaring the contract final; a runtime-feature contract without them is invalid.
