# Phase 5 — operations runbook

Everything here is a procedure an operator can follow with the commands that exist in this repository.
Where a step depends on infrastructure this deployment does not have (a licence, staging DNS/TLS, an
alert destination), the step says so instead of assuming it.

## 1. Health and status

```powershell
# Is the vendor up? (pinned 0.95.0)
pnpm ap:health

# What does the product think?
#   GET /api/v1/tenants/:tenantId/workspaces/:workspaceId/activepieces/status
#   -> reachable, healthy, latencyMs, licenceConfirmed, phase3IngressReady,
#      binding{state,provisioned}, embed{available, refusalCode, keyId, origin}

# Migrations
pnpm db:status
```

The status route separates three facts on purpose: reachability, licence, and binding. A single
"healthy" boolean would collapse a commercial refusal and an outage into one unhelpful signal.

## 2. Interpreting a refusal

| Customer sees                                               | Meaning                              | Operator action                                                 |
| ----------------------------------------------------------- | ------------------------------------ | --------------------------------------------------------------- |
| `403 ACTIVEPIECES_FEATURE_NOT_LICENSED`                     | no licence / no written confirmation | commercial decision; nothing to fix in code                     |
| `409 ACTIVEPIECES_PROJECT_NOT_PROVISIONED`                  | binding has no project reference     | expected on this deployment; provisioning is licence-gated      |
| `409 PHASE3_INGRESS_NOT_READY`                              | activation blocked by Phase 3 Gate E | Phase 3 owner must pass Gate E                                  |
| `409 ACTIVEPIECES_BINDING_MISMATCH`                         | workspace has no binding row         | data defect; inspect the workspace's row, do not insert by hand |
| `403 FORBIDDEN`                                             | SaaS authorization refused           | check membership/role, not the vendor                           |
| `429 RATE_LIMITED`                                          | per-user bucket exhausted            | client should honour `retry_after_seconds`                      |
| `503 ACTIVEPIECES_UNAVAILABLE` / `504 ACTIVEPIECES_TIMEOUT` | vendor down or slow                  | check `pnpm ap:status`, `pnpm ap:logs`                          |

Metrics make the first two families countable and separate:
`activepieces_licence_denials_total` versus `activepieces_adapter_calls_total{outcome=...}`.

## 3. Signing-key rotation

Preconditions: a licence (otherwise no token is ever minted and rotation is untested ceremony), and a
resolver bound to the deployment's secret store.

```powershell
# 1. Generate a new key outside the repository (never in Git, never in a shell history file).
#    RSA >= 2048 bits, PKCS#8 PEM.
# 2. Store it in the secret manager under a new reference; keep the old one in place.
# 3. Record the new kid + secret reference. The table allows exactly ONE active key.
#    Rotation is: BEGIN; retire old; insert new (state='active'); COMMIT.
# 4. Restart the API so the resolver picks up the new reference; confirm /status.embed.keyId.
# 5. Retire the old key only after its longest-lived token has expired (max TTL 600s).
```

Emergency (suspected key compromise): rotate immediately and accept that in-flight sessions fail. The
vendor will reject tokens signed by a key it does not know — which is the correct outcome. Do **not**
"fix" the outage by re-activating the compromised key.

## 4. Vendor outage

1. `pnpm ap:status`, `pnpm ap:logs` — is app/worker/redis/postgres up?
2. The product degrades safely: `status.reachable = false`, workflow routes refuse `503`, no token is
   minted, no iframe is created.
3. Restart with `pnpm ap:up` only if the container is down; the image is pinned, so a restart is not an
   upgrade.
4. Recovery check: `pnpm ap:health` returns `{"status":"Healthy"}` and `GET …/status` reports
   `reachable: true`.

## 5. Feature gate changes

`AP_INTEGRATION_MODE` and `AP_INTEGRATION_LICENCE_CONFIRMED` are read **at startup** and passed into
the module as a value. Changing either requires a restart, which is deliberate: a licence cannot expire
into an open gate on a running server.

Never set `AP_INTEGRATION_LICENCE_CONFIRMED=true` without the written confirmation on file. The
variable is an assertion by the operator, and a false assertion is exactly what the brief forbids.

## 6. Data operations

| Task              | Command                                          | Note                                           |
| ----------------- | ------------------------------------------------ | ---------------------------------------------- |
| Back up SaaS DB   | `pnpm db:backup`                                 | tested in Phase 2 against a throwaway database |
| Restore SaaS DB   | `pnpm db:restore`                                | refuses a corrupted archive before writing     |
| Back up vendor DB | `pnpm ap:backup`                                 | uses the vendor's own tooling                  |
| Inspect bindings  | tenant-scoped SQL only, with `app.tenant_id` set | never read the vendor's database               |

There are no connection credentials in the SaaS database to rotate, and no signing key material either:
`automation_signing_keys` holds a reference and a `kid`.

## 7. Known operational gaps

| Gap                     | Effect                                                                                          | Owner          |
| ----------------------- | ----------------------------------------------------------------------------------------------- | -------------- |
| No alert destination    | metrics and logs are emitted but nothing pages anyone; `P5-205` is BLOCKED                      | owner          |
| No remote Git remote    | no remote CI; all evidence is local commands                                                    | owner          |
| Staging DNS/TLS absent  | no public embed origin, no end-to-end HTTPS verification                                        | infrastructure |
| `P4-KI-40` open         | local dev secrets were printed once and must be rotated before non-development use              | owner          |
| No diagnostics endpoint | `P5-204` is satisfied by absence; a future platform route must use platform-staff authorization | platform       |

## 8. Emergency contacts / escalation

Not available in this repository. Until an alert destination and an on-call rotation exist, incidents
are found by a customer reporting them — which is why `P5-205` is recorded as BLOCKED rather than
"covered by monitoring".
