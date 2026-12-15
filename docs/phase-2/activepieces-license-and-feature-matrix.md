# Activepieces licence and feature matrix

What the pinned release (`0.95.0`) allows, what is gated, what was **observed**
during Phase 2, and what it means for the SaaS product. Anything marked _checked_
was verified against the vendor's own documentation for the pinned release or
observed on the running deployment; nothing here is inferred from marketing pages.

## Licence position

| Item                          | Finding                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------ |
| Core code                     | MIT licensed                                                                               |
| `packages/ee`                 | Commercial (`ee` = enterprise edition)                                                     |
| Edition under test            | `AP_EDITION=ee`, **free plan, no licence key** (ADR-001)                                   |
| Activating a licence later    | Possible in the UI without redeploying — the reason the vendor recommends starting on `ee` |
| Paid features used in Phase 2 | **None.** No gated capability is enabled, called, or claimed                               |

> **Open commercial question.** Running `ee` code while _not_ using paid features is
> what the vendor's own Docker installer defaults to. Whether we may ship `ee` inside
> a commercial multi-tenant SaaS **without** a licence, and on what terms, must be
> answered by the vendor before Phase 5 embedding. Tracked in
> [known-issues-and-deferred-items.md](known-issues-and-deferred-items.md).

## Feature matrix

| Capability                                     | Plan                    | Phase 2 status                                                                                                          | Evidence                            |
| ---------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Flows, flow versions, drafts, publishing       | Free                    | Available                                                                                                               | P2-FLW-010, P2-FLW-011              |
| Code step (sandboxed)                          | Free                    | Available, with **no network/filesystem/env** (ADR-005)                                                                 | P2-SEC-002/004/006/007              |
| Official piece catalog                         | Free                    | 778 pieces synced from the official registry                                                                            | P2-FLW-004                          |
| Webhook / schedule / manual triggers           | Free                    | Pieces present in the catalog                                                                                           | P2-FLW-004                          |
| Execution history and run logs                 | Free                    | Available; logs in object storage, zstd-compressed                                                                      | P2-FLW-015/024                      |
| **Projects (multi-tenancy)**                   | **Paid**                | **Gated: exactly one team project on the free plan**                                                                    | P2-FLW-002 (`402 FEATURE_DISABLED`) |
| SSO                                            | Paid                    | Not tested, not claimed                                                                                                 | —                                   |
| Roles / granular permissions                   | Paid                    | Not tested, not claimed                                                                                                 | —                                   |
| SCIM provisioning                              | Paid                    | Not tested, not claimed                                                                                                 | —                                   |
| Audit logs                                     | Paid                    | Not tested, not claimed                                                                                                 | —                                   |
| Secret managers                                | Paid                    | Not tested, not claimed                                                                                                 | —                                   |
| Piece management (custom/private pieces)       | Paid                    | Not tested. `/flags` reports `PRIVATE_PIECES_ENABLED: true` — a flag, not a validated capability                        | —                                   |
| Releases / Git Sync                            | Paid                    | Not tested, not claimed                                                                                                 | —                                   |
| Worker groups                                  | Paid                    | Not tested, not claimed                                                                                                 | —                                   |
| Global connections                             | Paid                    | Not tested, not claimed                                                                                                 | —                                   |
| Embeddable builder + JS SDK                    | Paid                    | Not tested, not claimed — relevant to Phase 5 embedding                                                                 | —                                   |
| Custom branding, template management           | Paid                    | Not tested, not claimed                                                                                                 | —                                   |
| Platform API keys for cross-project management | **Platform/Enterprise** | **Not available.** Documented as generated in the platform dashboard, which requires the Platform or Enterprise edition | See below                           |

## The finding that shapes later phases

The vendor's documentation states that API keys for cross-project management are
generated under the platform dashboard and are available "only in the Platform and
Enterprise editions".

That matters because the planned SaaS adapter needs to manage Activepieces
**projects on behalf of tenants** through the API. Two consequences:

1. The adapter's cross-project API depends on a **commercial** licence tier.
2. Until a licence exists, per-tenant isolation cannot be implemented through the
   project primitive at all — and on the free plan even a **second** team project
   is refused (`402 FEATURE_DISABLED`), which P2-FLW-002 records as measured
   behaviour rather than a doc quote.

This is a Phase 3+ design input, not something Phase 2 can solve. It is listed in
[activepieces-integration-capability-inventory.md](activepieces-integration-capability-inventory.md)
with the other adapter requirements.

## Telemetry

`AP_TELEMETRY_ENABLED=false` is set, and the vendor documents that it is honoured
from the first read of the platform setting. Two honest caveats, both observed:

- `GET /api/v1/flags` still returns a non-null `POSTHOG_PROJECT_TOKEN`, i.e. a
  telemetry token is served to the frontend even with telemetry disabled. Disabling
  telemetry is therefore an application-level decision inside the app, not a
  guarantee that no telemetry code loads in the browser. Anyone relying on
  "telemetry off" for data-residency reasons must verify this with the vendor and
  consider blocking the endpoint at the network edge instead.
- The UI's own "Deployment setup" switch is a separate, UI-only setting.

## What this means for the SaaS product

- Phase 2 delivered a working, sandboxed, backed-up workflow engine — usable as an
  internal platform, with exactly **one** project.
- Multi-tenant isolation via Activepieces projects requires a **paid** tier.
  Before committing to projects-as-tenants, confirm pricing and terms, or design
  the adapter around an alternative boundary (separate Activepieces deployments per
  tenant is the only licence-free isolation primitive, and it is expensive).
- Embedding the builder in the SaaS UI also requires a paid tier, so Phase 5 has
  the same dependency.
