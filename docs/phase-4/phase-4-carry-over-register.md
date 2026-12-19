# Phase 4 carry-over register

Phase 4 is **NOT COMPLETE**. Round 45 was accepted as a verified implementation and testing
milestone, and Phase 5 was authorised as a controlled track — but that authorisation does not
close Phase 4 and does not waive anything below.

This register is the single place unfinished Phase 4 requirements live while Phase 5 proceeds. An
item leaves this register only when its acceptance evidence exists and is recorded; "deferred by
agreement" is a status, not a completion.

Last updated: Round 45 (Phase 5 Stage 0 preflight).

## 1. Deferred acceptance requirements (approved)

Two catalogue scenarios were deferred with the owner's explicit approval. Both describe a
background-job path that Phase 4 does not contain, and neither may be satisfied by inventing a
scheduler purely to make a test id green.

### RLS-187 — background job establishes context from trusted persisted job metadata

- **Status:** deferred. Not passed. Not counted as passed.
- **Dependency:** a real background-job service in this platform (queue consumer or scheduler)
  that persists a job record and processes it in a scoped transaction.
- **Why not now:** `grep -E "@Cron|setInterval|SchedulerRegistry|BullMQ|@Processor|worker"`
  over `apps/api/src` matches nothing. There is no job to test; a fabricated one would test the
  fixture, not the product.
- **Acceptance evidence required when the dependency lands:**
  1. A job runner exists and is covered by its own test that shows a queued job actually executes.
  2. A test reads the tenant id from the persisted job record (not from the payload) and performs
     a scoped write inside `withTransaction`, asserting success and that the row is attributed to
     that tenant.
  3. A pooled-connection reuse case proving the job's context does not survive into the next
     consumer of the same connection (RLS-181 covers the request path; the job path must be shown
     separately).
  4. The rule encoded in the test comment: **context comes from the persisted record, never from
     an untrusted payload.**
- **Owner:** the phase that introduces background processing.
- **Release-blocking:** yes, for that phase. Not blocking Phase 5's controlled track, because
  Phase 5 introduces no background jobs.

### RLS-188 — background job supplying an arbitrary tenant id in an untrusted payload is refused

- **Status:** deferred. Not passed. Not counted as passed.
- **Dependency:** same as RLS-187 — the contrast case needs a job that carries a payload.
- **Why not now:** same absence. The request-path equivalent is proven (`RLS-178` forged selector
  does not establish context; `SEC-205` tenant substitution across path/body/query/header refused),
  but it is not the same property and must not be recorded as if it were.
- **Acceptance evidence required when the dependency lands:** a job whose payload carries a tenant
  id the record does not authorise must fail closed, affect zero rows, and emit the refusal in the
  audit trail.
- **Owner:** the phase that introduces background processing.
- **Release-blocking:** yes, for that phase.

## 2. External blockers (owner-held, never simulated)

| Blocker                                                                  | What it stops                                                  | Must not be faked as                            |
| ------------------------------------------------------------------------ | -------------------------------------------------------------- | ----------------------------------------------- |
| No git remote                                                            | CI pipeline; the `SEC-217` dependency gate as a release gate   | A green CI badge or a "CI passed" claim         |
| No mail provider credentials                                             | Real invitation and verification delivery (`MAIL_UNAVAILABLE`) | "Email sent"                                    |
| No staging domain/DNS/TLS                                                | Staging deployment, public webhook ingress                     | A staging URL or a live ingress                 |
| No alert destination                                                     | Monitoring rules that page a human                             | An "alerts configured" claim                    |
| No Activepieces licence key / no vendor confirmation for `ee`            | Project provisioning, embedding, cross-project keys            | A provisioned project or an embedded editor     |
| No second Activepieces project on the free plan (`402 FEATURE_DISABLED`) | Tenant-per-project isolation                                   | A workaround via DB writes or admin credentials |

## 3. Known-issue register status carried forward

Phase 4's issue register (`phase-4-known-issues.md`) remains the detail of record. Items still
open and relevant to Phase 5, with the ones Phase 5 must not make worse:

| Issue                                                     | State                            | Why Phase 5 cares                                                                                  |
| --------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------- |
| `P4-KI-09` CORS `allowedHeaders` lacks the CSRF header    | open                             | Any new Phase 5 browser call inherits the same defect.                                             |
| `P4-KI-33` web client `baseUrl: ''` with no rewrite/proxy | open                             | The UI cannot reach the API in a browser until chosen.                                             |
| `P4-KI-25`/`P4-KI-26`/`P4-KI-27` documentation staleness  | partly fixed                     | A stale capability claim is exactly what Phase 5 must avoid.                                       |
| `P4-KI-34`, `P4-KI-32`                                    | superseded (Round 45)            | Kept for history; both claims are false of the current tree.                                       |
| `P4-KI-36` recovery scripts                               | fixed and exercised by `OPS-222` | Any new Phase 5 table must survive the same restore drill.                                         |
| `P4-KI-39` image cannot run `NODE_ENV=development`        | open, documented                 | The image smoke test runs in `test`, not `development`.                                            |
| `P4-KI-40` dev secrets exposed in an operator transcript  | **new, open**                    | Rotate before non-development use; use `scripts/security/env-audit.mjs` for any future inspection. |

## 4. What Phase 5 inherits as _verified_ and must not regress

- 315/315 integration tests across 29 files, 333/333 unit tests across 23 files, typecheck and
  lint clean (Round 45, commit `bf0d626`).
- Load baseline: 100 users / 10 tenants measured with zero failures
  (`load-baseline.test.ts`, results in the Phase 4 completion report §18). Any change to login,
  session validation, tenant/workspace/membership listing must re-run it.
- FORCE RLS on every tenant-owned table, transaction-local context, non-superuser runtime role,
  and the privileged-role evidence in `RLS-183`/`RLS-184`.
- Phase 2/3 Activepieces containment: `AP_NETWORK_MODE=STRICT`, `SANDBOX_CODE_ONLY`, single-host
  SSRF allowlist, telemetry off, version pinned 0.95.0.

## 5. Re-entry condition for Phase 4 closure

Phase 4 may be declared COMPLETE only when:

1. RLS-187 and RLS-188 have executed evidence against a real job runner, or the owner formally
   retires them from the catalogue with an ADR that says the platform will never run background
   jobs in this database (which the roadmap contradicts).
2. The owner-held blockers above are resolved or explicitly accepted with their consequences
   written down.

Until then the Phase 4 completion report continues to state **NOT COMPLETE**.
