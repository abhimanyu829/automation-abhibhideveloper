# Phase 5 — known limitations

Every line here is something this deployment **cannot** do today, why, and who can change that. None of
them is a temporary annoyance that a later commit will quietly fix.

## 1. Licence-gated (owner: product + commercial)

| Limitation                         | Consequence                                                                                                                                                        | Unblock                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| No Activepieces licence            | `embed_session`, `embedded_builder`, `flows_list`, `flow_metadata`, `flow_authoring`, `run_history`, `connections`, `project_provisioning` are all `LICENSE_GATED` | purchase a licence **and** obtain written confirmation that embedding in a commercial multi-tenant SaaS is permitted |
| No written commercial confirmation | even with a licence, opening the gate would be an unauthorised act                                                                                                 | vendor agreement on file, with a reference and date                                                                  |
| No project provisioning            | `external_project_ref` is null by constraint; `PROJECT_NOT_PROVIDED` is the normal answer                                                                          | a licence plus a reviewed migration and adapter operation                                                            |
| No real token exchange             | a token has never been presented to the vendor; `P5-084`/`P5-090` are BLOCKED                                                                                      | licence + provisioned project                                                                                        |
| No real iframe                     | the builder has never rendered here; `Gate E` is BLOCKED                                                                                                           | licence + public embed origin with TLS                                                                               |

## 2. Phase 3 dependency (owner: Phase 3)

| Limitation                       | Consequence                                                                                                                                                  | Unblock                        |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| No public HTTPS origin / TLS     | webhook- and schedule-triggered flows cannot be verified                                                                                                     | Phase 3 Gate E                 |
| Activation closed                | `activation`, `webhook_triggers`, `scheduled_triggers`, `production_execution` are not `AVAILABLE`; `POST …/activate` answers `409 PHASE3_INGRESS_NOT_READY` | Phase 3 Gate E, then a licence |
| No observed webhook/schedule run | no evidence exists, and none is claimed                                                                                                                      | Phase 3 acceptance             |

## 3. Functionally absent in this stage (owner: later Phase 5 work, when unblocked)

| Limitation                          | Why it is absent                                                                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No project-API client               | there is no project API key and no endpoint this edition serves; a client would be a typechecked lie                                                                  |
| No flow creation or deletion routes | vendor writes that cannot work; a route that only refuses is a promise with an HTTP verb                                                                              |
| No connection OAuth flow            | no OAuth handler exists; `P5-157`–`P5-163` are BLOCKED rather than faked                                                                                              |
| No reconciliation job               | no vendor-side project exists to reconcile against; inventing a job would also be an invented scheduler (forbidden, and it would falsely "close" `RLS-187`/`RLS-188`) |
| No diagnostics endpoint             | `P5-204` is satisfied by absence: there is no route for an unauthorised caller to reach. A future platform route must use platform-staff authorization                |

## 4. Infrastructure (owner: owner / operator)

| Limitation           | Consequence                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------- |
| No Git remote        | remote CI cannot run; all evidence in this phase is produced by local commands and must be reproduced by the reader |
| No alert destination | metrics and logs are emitted but nothing pages anyone; `P5-205` is BLOCKED                                          |
| No staging DNS/TLS   | no end-to-end HTTPS verification, no public embed origin                                                            |
| `P4-KI-40` open      | local development secrets were printed once and require rotation before any non-development use                     |

## 5. Security limitations that are real, not pending

1. **The iframe cannot enforce the SaaS RBAC model.** Vendor roles are `ADMIN`/`EDITOR`/`VIEWER`;
   `workspace_operator` and `workspace_viewer` both map to `VIEWER`. SaaS enforces the stricter check
   on every route, and the documentation says the iframe does not.
2. **Revocation is not instantaneous for an open iframe.** Short TTL (180 s default) plus refusing new
   mints is the control. A member removed mid-session keeps the builder until their token expires.
   Documented in `embed-authentication.md`, not glossed over.
3. **No SRI on the SDK asset.** The URL is pinned to an exact version at one CDN origin; a hash cannot
   be computed at build time for a runtime-fetched asset. `script-src` and the exact-version check are
   the controls.
4. **DNS rebinding is mitigated, not eliminated.** The transport allowlists the host and refuses
   cross-host redirects; it cannot pin an IP for the life of a connection.
5. **A replay inside the token TTL window is possible.** `jti` is present but the vendor exchange is the
   only real clock.

## 6. Phase 4 carry-over, unchanged

`RLS-187` and `RLS-188` remain **DEFERRED**: no real background-job subject exists, and no scheduler was
invented to close them. Phase 4 remains **NOT COMPLETE**. `P4-KI-40` remains open. Phase 3 Gate E
remains blocked. See `docs/phase-5/phase-4-carry-over-register.md`.

## 7. What this document is not

It is not a list of things that will fix themselves. Each entry names an owner, and every entry that
blocks a vendor capability names the licence as the reason — because the licence is the reason.
