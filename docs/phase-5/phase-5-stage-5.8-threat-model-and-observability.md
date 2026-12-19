# Phase 5 — Stage 5.8: threat model and observability

**Status: COMPLETE for the closed-gate deployment.** Two artefacts and one deliberate absence.

## 1. Artefacts

| Artefact                   | Content                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------ |
| `security-threat-model.md` | 31 threats across six families, each with control, test, residual risk, and the gate it waits on |
| This stage record          | the observability decision and the `P5-204` absence argument                                     |

## 2. Observability that exists

| Signal                                                           | Where                               | Distinguishes                                                                                                |
| ---------------------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `activepieces_licence_denials_total{capability}`                 | `ActivepiecesMetrics.recordRefusal` | a commercial refusal — no vendor contact                                                                     |
| `activepieces_adapter_calls_total{outcome,capability}`           | adapter call sites                  | a real vendor outcome, including `ACTIVEPIECES_UNAVAILABLE`                                                  |
| `activepieces_adapter_latency_ms`                                | adapter call sites                  | latency, deliberately **not** labelled with a tenant, workspace, flow, or capability id                      |
| `activepieces_rate_limited_total`, `activepieces_timeouts_total` | transport                           | throttling versus slowness                                                                                   |
| `automation.embed_session.requested` audit event                 | `ActivepiecesWorkspaceService`      | success, denial, and failure, with a stable reason code and sanitized metadata                               |
| `GET …/status`                                                   | controller                          | reachability, health, latency, licence state, binding state, embed availability — reported as separate facts |

The licence-versus-outage split is the one that matters operationally, and it is asserted rather than
assumed: `activepieces-resilience.test.ts` drives a licence refusal and an outage through the same
metrics object and requires the licence denial to increment only the licence counter while the outage is a
call outcome (`P5-202`).

Latency labels are tested to contain no tenant, workspace, flow, or capability identifier. A metric that
labels by flow id is a metric that leaks a customer's activity into a time-series database.

## 3. The deliberate absence: diagnostics

`P5-204` requires that diagnostics be reachable only with operator authorization. This deployment ships
**no diagnostics route at all**, so the requirement is met by absence rather than by a guard:

- `GET …/activepieces/capabilities` and `…/status` require workspace membership like every other route;
- neither returns a secret, a key reference, an internal URL, or a vendor error message;
- there is no `/debug`, `/metrics`, or `/diagnostics` endpoint in the API;
- the in-process metric sink is not exposed over HTTP.

The reasoning is that a diagnostics endpoint on this deployment would have exactly one consumer — an
operator who already has database and log access — while adding a new unauthenticated-shaped surface. When
a platform-staff surface exists (it does not yet; there is no platform controller or guard in this
codebase), a diagnostics route belongs behind platform-staff authorization, and this record says so rather
than inventing a workspace-scoped debug route and calling it authorized.

## 4. What is claimed, and what is not

Claimed: the signals above are emitted, distinct, tested, and free of identifiers and secrets.

Not claimed: **delivery**. There is no alert destination and no on-call rotation, so nothing pages anyone
and `P5-205` is BLOCKED. An incident would currently be discovered by a customer. That sentence is in
`known-limitations.md` and `operations-runbook.md` as well, because it is the kind of gap that a green
metrics test would otherwise hide.
