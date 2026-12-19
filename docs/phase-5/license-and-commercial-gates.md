# Phase 5 — licence and commercial gates

## 1. The position, stated once

Activepieces' core is MIT-licensed. Its **Enterprise/cloud** features — the embedded builder, platform
API keys for multi-project management, and project provisioning — are commercially licensed, and
self-hosted use of them requires a licence from the vendor. The brief additionally requires _written
confirmation_ that embedding the builder inside a commercial multi-tenant SaaS is permitted.

Neither the licence nor the confirmation exists. The deployment runs `AP_EDITION=ee` with **no
licence**, which is why every commercial capability in this product is refused rather than attempted.

Nothing in Phase 5 changes that. What Phase 5 does is make the absence explicit, testable, and
impossible to mistake for a bug.

## 2. Gate mechanism

Two independent inputs, both required:

| Input                        | Variable                           | Current value       |
| ---------------------------- | ---------------------------------- | ------------------- |
| Integration mode             | `AP_INTEGRATION_MODE`              | unset → gate closed |
| Written confirmation on file | `AP_INTEGRATION_LICENCE_CONFIRMED` | unset → gate closed |

`readAutomationCapability` folds them into a single decision at startup. The adapter receives that
decision as a **value** (`ActivepiecesModule.register({config, licenceConfirmed})`), so a capability
gate cannot re-derive its own answer and disagree with the boot-time one.

A licence alone would open: embed session issuance, the embedded builder, flow/run listing and
metadata, connection metadata, project provisioning, workflow authoring, and deactivation.

A licence would **never** open the activation family. `activation`, `webhook_triggers`,
`scheduled_triggers`, and `production_execution` additionally require Phase 3 Gate E: a verified
public HTTPS origin, TLS, and observed webhook- and schedule-triggered runs. A licence is commercial
permission; it is not a working ingress.

## 3. Evidence register

| Question                                                | Answer                                                                               | Class                    |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------ |
| Exact edition state                                     | `AP_EDITION=ee`, no licence key present                                              | OBSERVED                 |
| Is embedding licensed here?                             | No                                                                                   | OBSERVED (no licence)    |
| Is commercial SaaS use permitted?                       | **Unresolved** — no written confirmation                                             | NOT VERIFIED             |
| Are project provisioning / cross-project APIs included? | No: the free plan rejects a second team project with `402 FEATURE_DISABLED`          | OBSERVED (Phase 2)       |
| Is the JWT provisioning flow included?                  | Not on this edition; the code path exists in the shipped bundle but is licence-gated | READ FROM IMAGE          |
| Tenant/user/project/execution limits                    | Not documented for this deployment                                                   | NOT VERIFIED             |
| Branding / domain / piece restrictions                  | Not documented for this deployment                                                   | NOT VERIFIED             |
| Vendor confirmation reference and date                  | **None**                                                                             | —                        |
| Features unavailable without the entitlement            | every capability except `instance_health` and `instance_flags`                       | OBSERVED by calling them |

## 4. What the closed gate looks like to a customer

- `GET …/capabilities` reports `embed_session: LICENSE_GATED` and `licenceConfirmed: false`.
- `GET …/status` reports `healthy: true` (the vendor is reachable) **and** `licenceConfirmed: false`,
  with `embed.refusalCode = ACTIVEPIECES_FEATURE_NOT_LICENSED`. Two separate facts, reported
  separately, because "healthy" must never be read as "licensed".
- `POST …/embed-session` → `403 ACTIVEPIECES_FEATURE_NOT_LICENSED`, no token.
- The UI renders `licence_disabled` and creates no iframe, no script, and no request.

## 5. What was explicitly not done

| Tempting shortcut                                           | Why not                                                                                   |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Insert rows into the vendor's database to unlock a feature  | Prohibited; the vendor's DB is not ours                                                   |
| Call private/undocumented endpoints                         | Prohibited, and unsupportable                                                             |
| Patch or ship vendor Enterprise code                        | Creates licence obligations and is prohibited                                             |
| Use a shared operator/admin credential to act for customers | Prohibited; destroys per-customer attribution                                             |
| Provision one deployment per tenant as a workaround         | Requires an architecture, cost, licensing, and operations decision that has not been made |
| Point all tenants at one project                            | Complete isolation failure, explicitly forbidden                                          |
| Convert `402 FEATURE_DISABLED` into a success               | Fabrication                                                                               |
| Show a mocked flow list as real data                        | Fabrication                                                                               |

## 6. Owner, and what unblocks what

| Blocker                                          | Owner                                   | Unblocks                                                                                                  |
| ------------------------------------------------ | --------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Vendor licence + written commercial confirmation | Product + commercial                    | Gate D (token exchange), Gate E (real builder), provisioning, flow/run/connection reads                   |
| Project provisioning on the purchased edition    | Vendor edition (depends on the licence) | `external_project_ref` can finally be non-null; every `PROJECT_NOT_PROVISIONED` refusal becomes reachable |
| Phase 3 Gate E (public origin, TLS, ingress)     | Phase 3 owner                           | activation family, regardless of licence                                                                  |
| Secret-manager resolver binding                  | Platform operator                       | real signing keys, replacing the environment-shaped default                                               |

## 7. Renewal and revocation

If a licence is withdrawn, the correct behaviour is the current behaviour: the gate closes and every
capability reports `LICENSE_GATED`. Because the gate is read at startup and passed as a value, a
restart is required to change it — which is the safe direction: a licence cannot expire into an open
gate on a running server, and a stale process cannot serve licensed behaviour after the entitlement is
gone without a restart being observable in the audit trail.

## 8. Statement of compliance

No paid capability was enabled. No entitlement was bypassed. No vendor credential was used to act on a
customer's behalf. No provisioning success was fabricated, and no shared project was substituted. Every
commercial capability is recorded as licence-gated with the evidence above.
