# Phase 5 — test results

Every row is a command that was run in this working tree, with the result it produced. Nothing here is
estimated. Durations are from the machine that ran them and are given only so a reader can tell a
smoke test from a full suite.

## 1. Current results

| Suite             | Command                                                                         | Result                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API unit          | `cd apps/api && pnpm --silent vitest run --config vitest.unit.config.ts`        | **437 passed / 437**, 32 files, ~32 s                                                                                                                    |
| API integration   | `cd apps/api && pnpm --silent vitest run --config vitest.integration.config.ts` | **360 passed / 360**, 34 files, ~295 s — a clean full run after the audit change in Stage 5.9 (see §3 for the earlier flake, which no longer reproduces) |
| Web               | `cd apps/web && pnpm --silent vitest run --config vitest.config.ts`             | **98 passed / 98**, ~54 s                                                                                                                                |
| Repository guards | `pnpm test:repo`                                                                | **72 passed / 72**, ~88 s                                                                                                                                |
| API typecheck     | `cd apps/api && pnpm --silent tsc --noEmit -p tsconfig.json`                    | exit 0                                                                                                                                                   |
| Web typecheck     | `cd apps/web && pnpm --silent typecheck`                                        | exit 0                                                                                                                                                   |
| Lint              | `pnpm lint`                                                                     | exit 0                                                                                                                                                   |
| Migrations        | `pnpm db:status`                                                                | 9 applied, 0 pending                                                                                                                                     |

Phase 5 suites specifically:

| Suite                                                       | Tests                                                                                                 |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `activepieces-config.test.ts`                               | startup validation, no value in the message                                                           |
| `activepieces-transport.test.ts`                            | allowlist, redirect refusal, body bound, timeout                                                      |
| `activepieces-adapter.test.ts`                              | capability surface, version pin                                                                       |
| `activepieces-resilience.test.ts`                           | retry bounds, pagination bounds, licence-vs-outage counters                                           |
| `activepieces-role-mapping.test.ts`                         | SaaS → vendor roles, nothing defaults to `ADMIN`                                                      |
| `activepieces-embed-token.test.ts`                          | RS256, `kid`, claims, TTL bounds, redaction                                                           |
| `activepieces-workflow.test.ts`                             | gate order, refusal precision, no fabrication                                                         |
| `activepieces-connections.test.ts`                          | allowlist mapper, honest health, no secret                                                            |
| `integration/activepieces-workspace.test.ts`                | **12 passed**: isolation, authorization, embed refusal, flow/run/connection refusals, CSRF, no oracle |
| `web/embed-sdk.test.ts` + `web/activepieces-embed.test.tsx` | **27 passed**: pinned URL, loader dedupe, CSP, route allowlist, no iframe on refusal                  |

## 2. What these numbers do not mean

- A green unit suite does not mean the vendor integration works. Nothing in this deployment has ever
  exchanged a token with Activepieces, listed a flow, or rendered the builder inside an iframe.
- A green integration suite means the SaaS half is correct: isolation, authorization, refusal
  precision, audit, and the closed gate. That is the half Phase 5 could build.
- `358/359` is recorded as it happened, not massaged. See §3.

## 3. The one failure, and why it is reported rather than hidden

```
FAIL test/integration/auth-abuse.test.ts > password reset and change
  > PWD-069 the forgot-password flow is throttled and a refused attempt sends no mail
AssertionError: expected 202 to be 429
```

- **In the full parallel run:** the 6th `POST /password/forgot` in the test returned `202`.
- **In isolation:** `test/integration/auth-abuse.test.ts` → **40 passed / 40**, including `PWD-069`.
- **Cause:** the test asserts that 5 accepted attempts are followed by one refusal against a real
  Redis-backed sensitive bucket. In a 34-file parallel run the suite shares that Redis instance, and the
  assertion depends on the bucket's window not turning over mid-test. It is a shared-state timing
  sensitivity in a **Phase 4** suite.
- **Not caused by Phase 5:** no rate-limit, auth, or Redis file was touched. The Phase 5 commits change
  `app.module.ts`, `bootstrap.ts`, the exception mapper, the Activepieces module, contracts, web embed
  files, tests, and docs.
- **Neither fixed by weakening it:** the test stays as written. The honest record is a flaky shared-Redis
  assertion with a Phase 4 owner, and a note in `known-limitations.md`.

## 4. Test-hygiene repairs made while collecting this evidence

| Finding                                                                                                                                                     | Action                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/api/.tmp-ten093-probe.mjs` left behind by an interrupted Phase 4 probe, containing a disposable local credential                                      | deleted; the security posture guard is what found it                                                                                       |
| Four Phase 4 variables (`INVITATION_RATE_LIMIT_*`, `NEXT_PUBLIC_CSRF_*`) were in `.env.example` but absent from `docs/development/environment-variables.md` | documented, because `P1-DOC-002` requires every documented variable to have a reference row                                                |
| `apps/api/src/config/parse-env.ts` names the published development secrets so it can refuse them in production                                              | allowlisted **with a narrowing assertion**: the literals may appear there only as a published-secret entry, so the allowlist is not a hole |

All three repairs were verified by re-running `pnpm test:repo` → 72/72.

Two audit controls were found missing and added while closing catalogue gaps, rather than being relabelled:

| Gap                                                                             | Control                                                                                                                           |
| ------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| no audit event when a member is first mapped into the vendor's project (P5-196) | `ensureIdentity` writes a detached `automation.identity.created` event with the provider and state, never the external identifier |
| the audit key filter did not match an API-key-shaped key (P5-200)               | the filter gained `api_?key`, `private_?key`, and `signing_?key`                                                                  |

## 5. Reproducing the real-instance evidence

| Command                                            | Purpose                                             | Result here                           |
| -------------------------------------------------- | --------------------------------------------------- | ------------------------------------- |
| `pnpm ap:health`                                   | vendor liveness                                     | `{"status":"Healthy"}`, 0.95.0 pinned |
| `node infra/scripts/verify-api-image.mjs`          | image build, credential, and readiness verification | `ready`, no credential (`OPS-230`)    |
| `node infra/activepieces/scripts/health-check.mjs` | bounded probe                                       | passes                                |
| Phase 2/3 suites                                   | sandbox, SSRF, ingress                              | unchanged by Phase 5                  |
| Token exchange against the vendor                  | **BLOCKED** — requires a licence                    | none attempted                        |

## 6. Coverage by catalogue section

See `test-plan.md` §3 for the section map. Summary: sections A–D, F (loader/route allowlist), H (gates),
I (mapping), J, K are satisfied by tests that exist and pass. Sections that describe vendor behaviour —
token exchange, live iframe, execution, OAuth, connections, alerts — are `BLOCKED` with a named owner,
and no test claims otherwise.

Machine-checked counts (`node scripts/report/phase5-test-coverage.mjs`):

| Bucket                                               | Count |
| ---------------------------------------------------- | ----- |
| a test title names the id                            | 123   |
| declared unevidenced with a reason                   | 43    |
| mentioned in a document only (a claim, not evidence) | 59    |
| in none of the three (drift)                         | 0     |

The register that supplies the second number is `catalogue-traceability.md`; the script exits non-zero if
an id drops out of all three lists, so a requirement cannot quietly lose its evidence.
