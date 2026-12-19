# Phase 5 — Stage 5.1: capability registry and adapter contract

Brief stage §20: "Build adapter interface, capability registry, config validation, health
diagnostics, error model, version guard, and test fakes for unit tests only. **Exit: unsupported
features cannot be called accidentally.**"

That exit condition is the whole design. Every decision below is judged by it.

Depends on Stage 5.0 (audit, `b7ccd08`) and the Stage 1 licence gate that Stage 5.0's subject
required (`9ebc6b6`), which stays the property of the tenancy module.

## 1. What was built

All under `apps/api/src/integrations/activepieces/` — a new directory, because the brief's §6.3
boundary is a module that did not exist and no existing module was a suitable host.

| File                           | Responsibility                                                                                                 |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `activepieces.errors.ts`       | The stable error vocabulary, `ActivepiecesError`, vendor-status→code mapping, retry classification             |
| `activepieces.config.ts`       | Environment validation: default-closed switches, origin parsing, version pins, bounded I/O, Phase 3 dependency |
| `activepieces.transport.ts`    | The only code in the SaaS that performs an Activepieces HTTP request; named operations only                    |
| `activepieces.capabilities.ts` | The capability registry, computed from config + licence + Phase 3                                              |
| `activepieces.adapter.ts`      | The adapter contract: `probe`, `readFlags`, `snapshot`, `capabilities`                                         |
| `activepieces.module.ts`       | Nest module: parses configuration at startup, refuses to boot on a problem, exports the adapter                |

## 2. How "unsupported features cannot be called accidentally" is achieved

Five mechanisms, deliberately layered so that no single mistake defeats them:

1. **There is no generic request method.** The transport accepts an operation _name_ from
   `ACTIVEPIECES_OPERATIONS` (`health`, `flags`) and interpolates the path itself. A caller cannot
   supply a URL, a path, a query or a method, so a "proxy any endpoint" feature cannot be built on
   it. `P5-030` asserts the adapter's whole prototype surface is six named methods and that none of
   `request`/`get`/`post`/`fetch`/`proxy`/`forward` exists.
2. **Every capability is closed by default.** `embedEnabled`, `projectApiEnabled` and the three
   trigger switches default to `false`; enabling one validates its prerequisites.
3. **A requested-but-impossible feature is forced off.** If an operator sets
   `ACTIVEPIECES_EMBED_ENABLED=true` without an origin or a signing key, the config reports the
   issue _and_ returns `embedEnabled: false`. Startup refuses on the issue; the forced-false value
   means even a caller who ignored the refusal gets a closed gate.
4. **The registry is the only gate, and it is computed.** Callers must pass
   `assertAvailable(capability)` before any vendor call; it consults the same registry the
   diagnostics view shows, so there is no second opinion to disagree with.
5. **Only two vendor operations exist at all.** Anything else is `NOT_IMPLEMENTED` — a state with no
   code path, which is a stronger guarantee than a disabled flag.

Layer 5 is the one that matters today: on this installation every paid capability is
`LICENSE_GATED` or `INFRA_BLOCKED`, and there is simply no method to call for any of them.

## 3. Configuration rules and why

| Rule                                                                                     | Reason                                                                                                                  |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Feature switches accept exactly `"true"` / `"false"`                                     | `"1"`, `"yes"`, `"on"` are guessed-at intent; a guess in a licence switch is how a paid capability turns on by accident |
| Base URL must be an origin only — no path, query, fragment, credentials                  | A path silently moves the API surface away from the reviewed one; credentials in a URL end up in logs                   |
| HTTPS required when any feature is enabled, or when `NODE_ENV=production`                | A plaintext integration origin is acceptable only for the local stack, and only with everything switched off            |
| `ACTIVEPIECES_BASE_URL` required when any feature is enabled                             | A switch that cannot work must not be accepted                                                                          |
| Embedding requires `..._PUBLIC_EMBED_URL` **and** a signing-key reference **and** key id | The browser needs an origin; the backend needs a key. Either missing means embedding cannot function                    |
| `ACTIVEPIECES_PROJECT_API_ENABLED` requires an API-key reference                         | Same logic for the project API                                                                                          |
| Activation/webhook/scheduled switches require `PHASE3_PUBLIC_INGRESS_READY=true`         | Phase 3 Gate E is the authority; a config flag cannot substitute an evidence review                                     |
| Versions must be exact semver; floating rejected                                         | The SDK/server pair was verified as a pair (audit §9.3, ADR-014)                                                        |
| Timeout bounded 1 s–30 s; response body bounded 4 KiB–4 MiB                              | A vendor cannot hold a request open or stream unbounded data                                                            |
| Secret settings are _references_ only; whitespace rejected                               | A pasted secret is a secret in the environment file and in every crash dump                                             |

Startup validation reuses the repository's existing `ConfigIssue` shape and
`formatConfigurationIssues`, so an operator sees the same message format as for every other
variable (§21).

## 4. Evidence

### 4.1 Tests

| Suite                       | Command                                                                                         | Result                                                       |
| --------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Config + startup validation | `pnpm --silent vitest run --config vitest.unit.config.ts test/unit/activepieces-config.test.ts` | part of 39 passing                                           |
| Transport + error mapping   | `… test/unit/activepieces-transport.test.ts`                                                    | part of 39 passing                                           |
| Registry + adapter          | `… test/unit/activepieces-adapter.test.ts`                                                      | part of 39 passing                                           |
| Stage 5.1 unit total        | the three files above                                                                           | **39 passed (39)**, exit 0                                   |
| Real instance evidence      | `… --config vitest.integration.config.ts test/integration/activepieces-adapter.test.ts`         | **8 passed (8)**, exit 0 — no skip, so the instance answered |
| Full unit suite             | `… --config vitest.unit.config.ts`                                                              | **382 passed (382) over 27 files**, exit 0 (was 343/24)      |
| Typecheck                   | `pnpm --silent tsc --noEmit -p tsconfig.json`                                                   | exit 0                                                       |
| Lint                        | `pnpm lint`                                                                                     | exit 0                                                       |

### 4.2 What the real-instance suite actually observed

Against `http://127.0.0.1:8080` in this session:

- `P5-001` — the pins are `0.95.0` and SDK `0.17.0`; the vendor exposes no version endpoint, so the
  pin is code + deployment config, as the audit records.
- `P5-006` — health `200`, `status: "Healthy"`, latency measured (sub-second, asserted under 5 s).
- `P5-007` — flags report `edition: "ee"` and an array of embed origins.
- `P5-008` — `embed_session` and `embedded_builder` are `LICENSE_GATED` with reason
  `licence_required`, while `instance_health`/`instance_flags` are `AVAILABLE`.
- `P5-010` — a healthy instance and an `ee` edition do **not** promote any paid capability: a green
  health check is not an entitlement.
- `P5-014` — a gated capability refuses with `ACTIVEPIECES_FEATURE_NOT_LICENSED` /
  `ACTIVEPIECES_CAPABILITY_UNAVAILABLE` and never reaches the network.
- `P5-015` — with a transport that fails the test if used, the refusal happens _before_ any call:
  `used === false`.

### 4.3 The behaviour under outage was exercised, not assumed

The transport tests use a fake fetch to prove: a timeout maps to `ACTIVEPIECES_TIMEOUT` without
leaking the abort reason; a network failure maps to `ACTIVEPIECES_UNAVAILABLE` (not to a request
rejection); a `302` is refused rather than followed; an oversized body is refused both when
`content-length` declares it and when the header lies; malformed JSON becomes a stable error, not a
`SyntaxError`; and `402` keeps the vendor status for logs while `toPublic()` omits it.

## 5. Findings from this stage

1. **The registry initially mis-reported the licence reason** as `not_configured` because it
   recycled the Stage 1 gate's mode-derived reason. Corrected: a licence-gated capability's reason is
   `licence_required`, and the code says why (`unlicensed()` no longer derives its reason).
2. **`ALLOWED_EMBED_ORIGINS` is empty on the instance** (audit finding). The registry reads it as
   data, and `embedded_builder` would stay `NOT_CONFIGURED`/`LICENSE_GATED` on that basis even with
   a licence.
3. **`PROJECT_RATE_LIMITER_ENABLED=false`** — no vendor-side project rate limiting exists here, so
   the SaaS-side limits required by `P5-166`/`P5-167` are the only back-pressure. Recorded as a
   design input for Stage 5.8 rather than as a defect.

## 6. Deliberately not done in this stage

- **The module is not wired into `AppModule` and adds no route.** A diagnostics endpoint must be
  operator-authorized (`P5-204`), which is Stage 5.8 work. An unwired module exposes nothing, and
  that is stated here rather than left as an inference.
- No vendor call beyond `health` and `flags`: both unauthenticated, both verified in the audit.
- No database change: the mapping tables come in Stage 5.3, extending the Phase 4 binding contract
  rather than replacing it.
- No JWT code, no SDK loader, no iframe. Stage 5.4/5.5 are licence-dependent, and the gate refusing
  them is the correct state.

## 7. Blockers unchanged

Licence (owner/vendor) — `embed_session`, `embedded_builder`, `flows_*`, `run_history`,
`connections`, `project_provisioning`. Phase 3 Gate E (owner infrastructure) — `activation`,
`webhook_triggers`, `scheduled_triggers`, `production_execution`. Phase 4 stays **NOT COMPLETE**
with `RLS-187`/`RLS-188` deferred.

## 8. Stage 5.2 (next)

Secure client hardening beyond Stage 5.1's baseline: correlation IDs through the adapter, bounded
retry for safe reads with jitter and a deadline (never for provisioning/creation/activation),
pagination primitives, per-operation rate limiting on the SaaS side, and a health diagnostics
service with metrics. Exit criterion: a real health read plus one approved read work against the
instance, and every other operation reports a precise licence/infrastructure blocker rather than a
generic failure.
