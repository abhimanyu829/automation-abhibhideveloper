# Phase 5 — Activepieces capability matrix

The machine-readable form of this table is the capability registry in
`apps/api/src/integrations/activepieces/activepieces.capabilities.ts`; the code is authoritative and
this document explains it. States are the registry's own vocabulary:

| State               | Meaning                                                                    |
| ------------------- | -------------------------------------------------------------------------- |
| **AVAILABLE**       | Built, configured and callable against the instance as it stands           |
| **LICENSE_GATED**   | Built, but the entitlement that permits its use is absent                  |
| **INFRA_BLOCKED**   | Built, but a control from an earlier phase (public ingress/TLS) is missing |
| **NOT_CONFIGURED**  | Built, but the operator has not configured it                              |
| **NOT_IMPLEMENTED** | Not built in this phase                                                    |

A state is computed on every read from configuration + licence decision + the Phase 3 dependency, so
a restart cannot leave a stale "enabled" behind. No state may be raised by a request.

## Current state of this installation (enterprise code, no licence)

| Capability             | State         | Reason             | Evidence                                                                   |
| ---------------------- | ------------- | ------------------ | -------------------------------------------------------------------------- |
| `instance_health`      | AVAILABLE     | —                  | `GET /api/v1/health` → `200 {"status":"Healthy"}`                          |
| `instance_flags`       | AVAILABLE     | —                  | `GET /api/v1/flags` → 200, `EDITION:"ee"`                                  |
| `embed_session`        | LICENSE_GATED | `licence_required` | Embedding is enterprise-only (vendor docs); `/api/v1/signing-keys` → `403` |
| `embedded_builder`     | LICENSE_GATED | `licence_required` | Same; also `ALLOWED_EMBED_ORIGINS=[]`                                      |
| `flows_list`           | LICENSE_GATED | `licence_required` | `/api/v1/projects` → `403`; platform API keys unavailable                  |
| `flow_metadata`        | LICENSE_GATED | `licence_required` | Same                                                                       |
| `flow_authoring`       | LICENSE_GATED | `licence_required` | Needs the embedded builder                                                 |
| `run_history`          | LICENSE_GATED | `licence_required` | `/api/v1/users` → `403`; no platform API                                   |
| `connections`          | LICENSE_GATED | `licence_required` | `/api/v1/connections` → `404`; needs the platform API                      |
| `project_provisioning` | LICENSE_GATED | `licence_required` | Second project answered `402 FEATURE_DISABLED` in Phase 2                  |
| `activation`           | INFRA_BLOCKED | `infra_blocked`    | Phase 3 Gate E: no public HTTPS origin/TLS                                 |
| `webhook_triggers`     | INFRA_BLOCKED | `infra_blocked`    | Same                                                                       |
| `scheduled_triggers`   | INFRA_BLOCKED | `infra_blocked`    | Same; scheduling never verified end to end                                 |
| `production_execution` | INFRA_BLOCKED | `infra_blocked`    | Same                                                                       |

## State after a licence is supplied (the only path that changes this table)

| Capability                                                                     | Required to reach AVAILABLE                                                                                    |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `embed_session`                                                                | Written licence confirmation **and** `ACTIVEPIECES_EMBED_ENABLED=true` with a signing-key reference and key id |
| `embedded_builder`                                                             | The above **and** `ACTIVEPIECES_PUBLIC_EMBED_URL` on HTTPS with `ALLOWED_EMBED_ORIGINS` set on the instance    |
| `flows_list`                                                                   | The above **and** `ACTIVEPIECES_PROJECT_API_ENABLED=true` with an API-key reference                            |
| `flow_metadata`, `flow_authoring`, `run_history`, `connections`                | Then Stage 5.6 / 5.7 implementation                                                                            |
| `project_provisioning`                                                         | Then a provisioning adapter, plus a plan that permits more than one project                                    |
| `activation`, `webhook_triggers`, `scheduled_triggers`, `production_execution` | **Unaffected by a licence.** These need Phase 3 Gate E, not money                                              |

That last row is the distinction the brief insists on: a licence buys the ability to _author_ and
_observe_; it does not buy a public HTTPS origin.

## Refusal codes

| State                            | Code a caller receives                |
| -------------------------------- | ------------------------------------- |
| LICENSE_GATED                    | `ACTIVEPIECES_FEATURE_NOT_LICENSED`   |
| INFRA_BLOCKED                    | `PHASE3_INGRESS_NOT_READY`            |
| NOT_CONFIGURED / NOT_IMPLEMENTED | `ACTIVEPIECES_CAPABILITY_UNAVAILABLE` |
| AVAILABLE                        | no refusal                            |

## Evidence for this table

| Claim                        | How it was checked                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| Edition is `ee`              | `AP_EDITION=ee`; `/api/v1/flags` → `EDITION:"ee"`                                                 |
| No licence                   | No gated feature reported enabled (`SHOW_PROJECT_MEMBERS=false`, `AUDIT_LOG_RETENTION_DAYS=null`) |
| Embedding is enterprise-only | Vendor docs, "Embedding is available on our enterprise plan"                                      |
| Embed origins unset          | `/api/v1/flags` → `ALLOWED_EMBED_ORIGINS: []`                                                     |
| Signing keys are admin-gated | `/api/v1/signing-keys` → `403`; key creation is a Platform Admin UI action                        |
| No platform API keys         | `/api/v1/platform-api-keys` → `404` in this build; keys need platform admin                       |
| Provisioning refused by plan | Phase 2: second project → `402 FEATURE_DISABLED`                                                  |
| Phase 3 ingress blocked      | ADR-009 / Gate E; no public DNS or TLS                                                            |
| No stale enabled state       | The registry is a pure function; `activepieces-capability-registry` tests assert both states      |

Test IDs covering this matrix: `P5-007`, `P5-008`, `P5-009`, `P5-010`, `P5-014`, `P5-015`,
`P5-139`…`P5-143`, `P5-164`.
