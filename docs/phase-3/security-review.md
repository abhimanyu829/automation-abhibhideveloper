# Security review — Phase 3 execution tier

Scope: what Phase 3 added or changed and the threats it addresses. Phase 2's
platform-level review (`docs/phase-2/security-model.md`) still applies and is not
repeated here.

Pinned release: **0.95.0** — no upgrade was performed, so no unreviewed upstream
changes entered this phase.

---

## 1. Threats and controls

| #   | Threat                                                          | Control                                                                                 | Evidence                   |
| --- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------- |
| T1  | A compromised worker decrypts every tenant's stored credentials | Worker holds no `AP_ENCRYPTION_KEY`; decryption happens in the app                      | P3-024/026, ADR-007        |
| T2  | A compromised worker forges a user or worker session            | Worker holds no `AP_JWT_SECRET`; it presents a pre-signed token instead                 | P3-026, P3-019             |
| T3  | A compromised worker reads/writes all flows and runs directly   | No database credential in the worker                                                    | P3-024, ADR-007            |
| T4  | Rogue or misconfigured worker joins the pool                    | Handshake requires a token whose signature and claims verify                            | P3-017/018/019             |
| T5  | Worker token leaks into logs                                    | Token never logged; asserted against the worker's own log                               | P3-020, §4                 |
| T6  | Executed code reaches the cloud metadata service                | SSRF guard in `STRICT` mode                                                             | P2-SEC-002                 |
| T7  | Executed code reaches the database                              | SSRF guard; DB not in the allow-list                                                    | P2-SEC-004                 |
| T8  | Executed code reads the host filesystem / environment           | Sandbox permissions (no fs, no env, no net)                                             | P2-SEC-006/007             |
| T9  | One runaway flow exhausts the host                              | Per-container memory/CPU/pids limits + per-sandbox memory ceiling                       | ADR-010                    |
| T10 | Webhook caller impersonates a legitimate sender                 | Webhook piece `authType` (`header`/`hmac`) — capability verified, configuration pending | `webhook-ingress.md` §2/§6 |
| T11 | Webhook payload floods the queue                                | Payload size cap (25 MB) + async acceptance; backpressure observed at small scale       | P3-082, P3-084             |
| T12 | Forwarding header spoofing bypasses HTTPS assumptions           | Headers trusted only from the proxy                                                     | ADR-009                    |
| T13 | Secrets committed to the repository                             | `.env` git-ignored; tokens generated, never written to tracked files                    | `.gitignore:11`            |
| T14 | A worker container is started with a tampered environment       | Compose anchor is the single source; exact `AP_*` allow-list asserted                   | P3-024                     |

## 2. Credential exposure before and after Phase 3

| Credential          | Phase 2 worker | Phase 3 worker | Why the change is safe                             |
| ------------------- | -------------- | -------------- | -------------------------------------------------- |
| `AP_ENCRYPTION_KEY` | present        | **absent**     | Worker receives already-decrypted step input       |
| `AP_JWT_SECRET`     | present        | **absent**     | Worker presents a pre-signed token, never signs    |
| `AP_POSTGRES_*`     | present        | **absent**     | Worker persists nothing                            |
| `AP_REDIS_*`        | present        | **absent**     | App owns the queue and pushes jobs over the socket |
| `AP_S3_*`           | present        | **absent**     | App writes run logs                                |
| `AP_WORKER_TOKEN`   | (unused)       | **present**    | The one credential the worker needs by design      |

This reduction was established by reading `packages/server/worker` in the pinned
image: no component there references a database driver, Redis client, S3 SDK or
`jsonwebtoken`.

## 3. Accepted risks (documented, not hidden)

| Risk                                                                                                                                                             | Severity           | Why accepted                                                             | Mitigation                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| **Token rotation is not revocation.** The app verifies signature+claims and looks up nothing, so a leaked worker token stays valid until `AP_JWT_SECRET` rotates | Medium             | Inherited from the pinned release; revocation needs an auth-model change | Token lives only in the worker's env, never logged; worker's blast radius already reduced by T1–T4 |
| Rotating `AP_JWT_SECRET` invalidates all user sessions                                                                                                           | Medium             | Same root cause                                                          | Rotate during a maintenance window; procedure in `deployment-runbook.md`                           |
| `authType: none` is the webhook default                                                                                                                          | Medium             | A release default, not a defect                                          | Audit ingress flows before going public (`webhook-ingress.md` §6)                                  |
| Worker token has a 100-year expiry                                                                                                                               | Low                | Vendor behaviour                                                         | Rotation via `pnpm ap:worker:token --rotate`                                                       |
| No metrics/alerting backend                                                                                                                                      | Low (availability) | Owner-supplied dependency                                                | Manual scripts (`worker-health`, `queue-status`)                                                   |

## 4. Secret handling rules (and how they are enforced)

1. Secrets live only in `infra/activepieces/.env`, which is git-ignored.
2. Generated values are created by `scripts/setup-env.mjs`; the worker token is
   signed by the JWT secret written in the same run, so the two cannot disagree.
3. `scripts/validate-config.mjs` verifies the token's signature and claims at
   deploy time — a stale token fails before a worker starts, not after.
4. No script prints a secret value; audits read environment **names** only.
5. Test output contains synthetic data only.

## 5. What was deliberately NOT done to make a test pass

Recorded because these are the tempting shortcuts in this area:

- Did not widen the SSRF allow-list from one host to a subnet (ADR-008).
- Did not switch `AP_NETWORK_MODE` to a permissive value.
- Did not give the worker the JWT secret so it could mint its own token.
- Did not disable certificate verification anywhere in the ingress tests.
- Did not treat a `200` from a webhook as proof of execution.
- Did not mark any public-HTTPS row PASS on the strength of a loopback or local-CA
  run.

## 6. Residual gaps before production

1. Public DNS, trusted TLS and an external-client verification (ADR-009 unblock list).
2. `authType` configured on real ingress flows (capability verified, config pending).
3. Alert destination for worker-down / queue-age conditions.
4. A revocation-capable worker identity, which would require moving off the pin.
5. Rate limiting at the proxy, once a proxy runs in front of a public name.
