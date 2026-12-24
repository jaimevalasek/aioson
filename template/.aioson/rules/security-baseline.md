---
name: security-baseline
description: Secure by Default baseline controls for technical agents
priority: 10
version: 1.1.0
agents: [sheldon, planner, dev, qa, tester, pentester]
modes: [planning, executing]
task_types: [security, auth, hardening]
load_tier: trigger
enforcement: [insecure-pattern, missing-protection]
triggers: [security, auth, login, password, upload, secret, token, permission, ownership, rate limit, payment, multi-tenant, sanitize, session, cookie, cors, webhook, pwa, offline, service worker, personal data, dados pessoais]
---

# Security Baseline — Secure by Default

> Implements `Article VII — Zero Trust by Default` of the AIOSON constitution.
> Loaded by technical and PRD-enrichment agents when security triggers fire:
> `@sheldon`, `@planner`, `@dev`, `@qa`, `@tester`, and
> `@pentester`. Product, copy, design and orchestration scopes are out of band.

This rule defines the minimum security baseline every technical agent must
respect. It does **not** promise absolute security. It declares concrete
controls, expected evidence and how concrete risk surfaces trigger them.
Deviations are allowed only when recorded as an explicit constraint in the
feature PRD with N/A rationale.

## Risk-trigger policy

| Delivery size | Verification depth after a control is triggered |
|---|---|
| **MICRO** | Check only the applicable control at the changed boundary with focused negative evidence. |
| **SMALL** | Check applicable controls plus one relevant regression path. |
| **MEDIUM** | Map the wider trust boundary for each detected risk and add deeper negative/integration evidence where that risk warrants it. |

No command or specialist runs automatically from classification. High/Critical
reproducible findings block delivery at every size. `@pentester` (`app_target`
mode) may be invoked for auth, money, ownership, uploads, external URLs, or
suspicious findings regardless of classification, and only when that concrete
surface merits an adversarial pass.

## Measured part

`aioson rules:check . --changed` reads the delivered code against this rule and
runs by itself when Dev or QA completes. `HIGH` is a hole the text proves and
refuses the handoff. `MED` is a signal that needs an answer: fix it, or name
what already protects it outside this repository. It proves only what is written
or never mentioned; ownership, limits and business rules still need the negative
test their control asks for.

## Severity scale

| Severity | Examples |
|---|---|
| `critical` | Ownership bypass, financial race condition, committed production secret. |
| `high` | Missing server-side validation, unsafe upload signature handling, missing rate limit on sensitive endpoint. |
| `medium` | Unsanitized external URL, low-impact tracker, storage boundary abuse surface. |
| `advisory` | Low-impact recommendations or surfaces marked N/A with explicit rationale. |

## Direct LLM mode (no CLI)

When the `aioson` CLI is unavailable, agents must fall back to **checklist-only
verification** of the controls below, record the limitation in the session
devlog, and **must not** fabricate runtime telemetry events. Findings still
land in `.aioson/context/security-findings-{slug}.json` (one of the few
machine-readable exceptions allowed under `.aioson/context/`).

## Controls

### SEC-SBD-01 — Server-side input limits

- Maps to: OWASP `A05:2025` Injection / `A06:2025` Insecure Design / `A10:2025` Mishandling of Exceptional Conditions
- Default severity: `high`
- Owner agent: `@dev` (implements), `@sheldon` (declares limits in the PRD), `@qa` (verifies)
- Applies to: sheldon, dev, qa
- Trigger policy: applies when the feature accepts user input; evidence depth follows the actual boundary and risk.
- Required evidence: explicit field-length / type / range limits enforced server-side, plus negative tests asserting rejection on overflow or wrong type. N/A rationale required when feature has no user input.

### SEC-SBD-02 — Upload file signature validation

- Maps to: OWASP `A05:2025` Injection / `A06:2025` Insecure Design / `A08:2025` Software or Data Integrity Failures
- Default severity: `high`
- Owner agent: `@dev` (implements), `@qa` (verifies)
- Applies to: sheldon, dev, qa
- Trigger policy: applies when the feature accepts uploads.
- Required evidence: magic-byte / file-signature validation independent of MIME header and extension; rejection test for spoofed extension. N/A when no upload surface exists.

### SEC-SBD-03 — Ownership / IDOR authorization

- Maps to: OWASP `A01:2025` Broken Access Control
- Default severity: `critical`
- Owner agent: `@dev` (implements), `@sheldon` (maps promised surfaces in the PRD), `@qa` (verifies)
- Applies to: sheldon, planner, dev, qa
- Trigger policy: applies to every endpoint that returns or mutates per-user data.
- Required evidence: ownership check at the data layer (not only route), and a negative test where user A attempts to access user B's resource and receives 403/404. N/A only when resource is intentionally public.

### SEC-SBD-04 — Atomic critical state changes

- Maps to: OWASP `A06:2025` Insecure Design / `A10:2025` Mishandling of Exceptional Conditions
- Default severity: `critical`
- Owner agent: `@planner` (plans the boundary), `@dev` (implements), `@qa` (verifies)
- Applies to: planner, dev, qa
- Trigger policy: applies to money, inventory, quotas, ownership transfers, and balance updates.
- Required evidence: transactional boundary (DB transaction, row lock, or equivalent) plus a concurrency test or documented invariant proving no double-spend / lost update. N/A when feature has no shared mutable state.

### SEC-SBD-05 — Secrets outside code

- Maps to: OWASP `A02:2025` Security Misconfiguration / `A04:2025` Cryptographic Failures
- Default severity: `critical` (committed) / `high` (config drift)
- Owner agent: `@dev` (implements), `@qa` (verifies)
- Applies to: sheldon, planner, dev, qa
- Trigger policy: applies whenever code or configuration could contain secrets.
- Required evidence: secrets loaded from environment / vault / managed config; `.env` and equivalents in `.gitignore`; secret-scan pass on diff. Brownfield exception: pre-existing secret must be rotated and tracked, never silently kept.

### SEC-SBD-06 — External URL sanitization

- Maps to: OWASP `A05:2025` Injection / `A06:2025` Insecure Design; OWASP API `API7:2023` SSRF when fetched server-side
- Default severity: `medium` (raises to `high` when URL is followed server-side)
- Owner agent: `@dev` (implements), `@qa` (verifies)
- Applies to: sheldon, dev, qa
- Trigger policy: applies when the feature accepts or follows external URLs.
- Required evidence: scheme allowlist, host validation, SSRF protection (private-range block) when followed server-side, escaping when rendered. N/A when no external URL is accepted.

### SEC-SBD-07 — Storage default-deny / RLS boundary

- Maps to: OWASP `A01:2025` Broken Access Control / `A02:2025` Security Misconfiguration
- Default severity: `critical`
- Owner agent: `@planner` (plans the boundary), `@dev` (implements), `@qa` (verifies)
- Applies to: planner, dev, qa
- Trigger policy: applies to every multi-tenant or per-user store.
- Required evidence: storage layer denies by default (RLS policies enabled, bucket private, queue ACL closed) plus a negative test from an unauthorized identity. N/A when storage is single-tenant and intentionally public.

### SEC-SBD-08 — Auth enumeration / rate limiting

- Maps to: OWASP `A07:2025` Authentication Failures
- Default severity: `high`
- Owner agent: `@dev` (implements), `@qa` (verifies)
- Applies to: sheldon, dev, qa
- Trigger policy: applies to login, password reset, signup, OTP, and any auth-adjacent endpoint.
- Required evidence: per-endpoint rate limit (per IP and per identifier), uniform error response for "user not found" vs "wrong password", lockout or backoff after N failures, and a negative test asserting enumeration is not possible. N/A when feature has no auth surface.

### SEC-SBD-09 — Browser and origin protection

- Maps to: OWASP `A02:2025` Security Misconfiguration / `A05:2025` Injection (XSS containment)
- Default severity: `medium` (`high` when any origin is accepted with credentials)
- Owner agent: `@planner` (names where it is set), `@dev` (implements), `@qa` (verifies on the running app)
- Applies to: planner, dev, qa
- Trigger policy: applies to every application that serves pages or answers a browser.
- Required evidence: one place at the server entry (or a named proxy) sending Content-Security-Policy with `frame-ancestors`, `X-Content-Type-Options: nosniff`, Referrer-Policy, and HSTS under HTTPS; a CORS list of the product's own origins; errors that never return stack, query or path. A host that legitimately embeds the app is named in `frame-ancestors`. Read the headers from a real response, on the page and on the API.

### SEC-SBD-10 — Session and request integrity

- Maps to: OWASP `A07:2025` Authentication Failures / `A01:2025` Broken Access Control (CSRF) / `A08:2025` Software or Data Integrity Failures
- Default severity: `high`
- Owner agent: `@planner` (plans the session model), `@dev` (implements), `@qa` (verifies)
- Applies to: planner, dev, qa
- Trigger policy: applies to sign-in sessions, cookies, links that grant access, and webhooks.
- Required evidence: session cookies `HttpOnly`, `Secure` and `SameSite`; random tokens stored only as a hash; sessions ended on sign-out, password change and deactivation; state never changed by `GET`, and cross-site writes refused; webhooks verified by signature over the raw body and safe to receive twice. Negative tests: a revoked session, a forged webhook.

### SEC-SBD-11 — What goes out, what comes in

- Maps to: OWASP `A01:2025` Broken Access Control; OWASP API `API3:2023` Broken Object Property Level Authorization
- Default severity: `high`
- Owner agent: `@sheldon` (names personal data and who sees each), `@dev` (implements), `@qa` (verifies)
- Applies to: sheldon, planner, dev, qa
- Trigger policy: applies to every API between a client and stored records, and to personal data.
- Required evidence: responses built from a named list of fields (never the whole record); writes accept only the fields a schema allows; owner, role, price, credit and status always come from the server; personal data kept to what the feature needs, with a way to erase it, and out of logs, URLs and notification text. Negative test: an extra privileged field in the body changes nothing.

### SEC-SBD-12 — Installed and offline client

- Maps to: OWASP `A06:2025` Insecure Design / `A04:2025` Cryptographic Failures; OWASP Mobile `M9:2024` Insecure Data Storage
- Default severity: `medium` (`high` when the client decides price, plan or permission)
- Owner agent: `@planner` (decides what stays on the device), `@dev` (implements), `@qa` (verifies)
- Applies to: sheldon, planner, dev, qa
- Trigger policy: applies to PWA, mobile and desktop clients, service workers, and anything kept on the device.
- Required evidence: the server validates again everything the client synchronizes, and a repeated send changes nothing twice; no credential in web storage; the service worker keeps the app shell, not authenticated answers; sign-out clears the local data and the device's notification subscription. Any plan or limit kept on the device is stated as a convenience, not a control.

## Out of scope (v1)

The following are explicitly **not** part of this baseline and require a future
PRD before adoption: deceptive endpoints (honeypots), jump-scare responses,
adversarial CAPTCHAs, and any technique whose primary purpose is to deceive
attackers. The baseline is preventive, not deceptive.

## Maintenance

- Control IDs are stable. Adding a control means appending the next number, never
  renumbering or repurposing an existing ID.
- Severity defaults can be raised per-feature in the PRD with rationale; they cannot be silently lowered.
- Changes to this rule require an explicit decision recorded in the relevant
  feature spec and a `last_amended`-style note in the constitution if they
  alter Article VII semantics.
