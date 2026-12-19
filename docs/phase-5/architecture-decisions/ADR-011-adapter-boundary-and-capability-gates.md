# ADR-011 — A single Activepieces adapter boundary with a server-side capability registry

- **Status:** Accepted
- **Date:** 2026-06-12
- **Phase:** 5 (Stage 5.1, extended in 5.2–5.4)
- **Supersedes:** none. Follows the numbering of `docs/adr/0001…0006` and
  `docs/phase-3/architecture-decisions/ADR-007…010`; no Phase 4 ADRs exist, so Phase 5 starts here.

## Context

Activepieces 0.95.0 is deployed beside the SaaS platform and is the authority for flows, runs,
connections, and execution state. The platform must reach it for health, capability discovery, and —
once licensed — embed sessions, project provisioning, flows, runs, and connections. The installed
edition is `ee` **without a licence**, so most of that surface is refused at runtime by the vendor
(`402 FEATURE_DISABLED`) or is unreachable because no signing key or origin is configured.

Three failure modes had to be designed out before any feature was written:

1. **An accidental proxy.** A generic `request(path)` helper would let a later, rushed change reach
   any vendor path — including undocumented ones — with service credentials.
2. **A capability that looks available but is not.** A settings page that says "embedding: enabled"
   while the deployment is unlicensed turns a missing licence into a customer-facing bug report.
3. **A second copy of vendor knowledge.** If the licence decision, the version pin, and the error
   mapping are re-derived per call site, they will disagree, and the disagreeing copy will be the one
   that decides whether to send a request.

## Decision

1. **One module owns every Activepieces network call.** `src/integrations/activepieces/` is the only
   place a vendor URL, credential, or path exists. Other modules inject the adapter or a service from
   this module; they never receive a transport, a base URL, or a token.
2. **No generic request method exists.** The transport accepts an _operation name_ from a closed list
   (`ACTIVEPIECES_OPERATIONS`) and constructs the path itself, so "proxy any path" is not expressible.
   The adapter's prototype is asserted to be exactly its named methods, and the list of forbidden
   generic names is asserted too.
3. **Capabilities are a registry, not a guess.** `buildCapabilityRegistry({config, licenceConfirmed})`
   maps fourteen capability ids to one of `AVAILABLE` / `LICENSE_GATED` / `INFRA_BLOCKED` /
   `NOT_CONFIGURED` / `NOT_IMPLEMENTED`. Refusals are computed from evidence: a feature requiring a
   licence is `LICENSE_GATED` when the confirmation variable is unset, and a feature requiring public
   ingress stays refused while `PHASE3_PUBLIC_INGRESS_READY` is false.
4. **The gate is a single function that refuses, and it is public.** `requireCapability(id)` throws
   `ACTIVEPIECES_FEATURE_NOT_LICENSED`, `ACTIVEPIECES_CAPABILITY_UNAVAILABLE`, or
   `PHASE3_INGRESS_NOT_READY` _before_ any network call. The embed-token service routes through the
   same function even though it performs no network call, so there is one gate rather than two.
5. **Refusals are counted separately from failures.** `ActivepiecesMetrics.recordRefusal` records a
   licence or configuration denial in its own counter, so an operator can tell "we are not allowed"
   from "the vendor is down" without reading logs.
6. **Configuration is default-closed.** Every feature switch accepts exactly `true` or `false`; a
   feature requested without its prerequisites is forced off _and_ reported as a configuration issue,
   so a deployment cannot half-enable embedding.

## Alternatives considered

- **An HTTP client class with `get`/`post` and a base URL.** Rejected: this is the proxy shape, and
  reviewing every future call site for path safety is a weaker control than making the unsafe call
  unexpressible.
- **Capability checks at each call site.** Rejected: a missed check is invisible until it is a
  security finding, and the registry is exactly the artifact a reviewer can read.
- **A vendor SDK or generated client.** Rejected for now: no official server-side client for the
  licensed API surface is published for this release, and vendoring the Enterprise server code is
  forbidden by the brief and by the unresolved licence question.
- **Treating `GET /health` as proof of availability.** Rejected outright: health 200 with no licence
  proves a process is running, nothing more (`P5-010`).

## Consequences

- A new vendor capability requires a registry entry, a config flag with a prerequisite, and a test —
  three visible edits, which is the intended friction.
- The adapter is deliberately small (seven prototype methods); anything larger means a capability was
  added without going through the registry.
- Operators see refusals as refusals: `GET /api/v1/health` never reports a licence-gated capability as
  ready, and diagnostics name the code rather than a generic failure.
- The module is not wired into `AppModule` yet, and adds no route. That is recorded as
  NOT_STARTED rather than implied by the presence of the code.

## Security and licensing implications

- Service credentials stay inside the adapter; the browser never receives an API key, a private
  signing key, or a base URL of the internal instance.
- The activation family (webhook, scheduled, production execution) is refused by the _same_ registry
  that refuses unlicensed features, and cannot be enabled by configuration alone — it requires the
  Phase 3 evidence review to have published `PHASE3_PUBLIC_INGRESS_READY`.
- Buying a licence would open embed/flows/runs/connections/provisioning. It would not open the
  activation family, and the registry keeps those two decisions independent.

## Verification

`test/unit/activepieces-config.test.ts`, `activepieces-transport.test.ts`,
`activepieces-adapter.test.ts` (unit + real-instance), `test/integration/activepieces-adapter.test.ts`,
`test/integration/automation-capability.test.ts`, `test/unit/automation-capability.test.ts`. Evidence
recorded in `docs/phase-5/phase-5-stage-5.1-capability-registry-and-adapter.md` and
`phase-5-stage-5.2-client-hardening.md`.

## Status in one line

Adapter, registry, config validation, error model, transport, retry, pagination, and metrics: **done
and verified locally**. Licensed operations: **refused by design**, each with its state recorded in
`activepieces-capability-matrix.md`.
