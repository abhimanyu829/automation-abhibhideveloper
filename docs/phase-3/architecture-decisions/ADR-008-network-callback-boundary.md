# ADR-008 — Keep SSRF protection strict and exempt exactly one callback host

- **Status:** Accepted
- **Date:** 2026-12-15
- **Phase:** 3
- **Amends:** the Phase 2 SSRF decision (strict mode plus a pinned allow-list)
- **Evidence:** `docs/phase-2/security-model.md`, `infra/activepieces/scripts/validate-config.mjs`, `tests/activepieces/platform.test.ts` (P2-SEC-002/004/006/007), `tests/workers/worker.test.ts`

## Context

Phase 2 shipped with `AP_NETWORK_MODE=STRICT` and an SSRF allow-list that was
empty. Every health signal was green — containers healthy, HTTP health endpoint
`Healthy`, UI loaded, queue connected — and **every single run failed with
`INTERNAL_ERROR`**.

The cause was structural, not incidental. A worker does not only execute a flow;
during execution it reports progress back to the app. The URL it calls is
`AP_FRONTEND_URL`. Under `STRICT` with no exemptions, that call is indistinguishable
from a server-side request forgery attempt, so the worker's own progress flush was
blocked, and the run died at the reporting step rather than at the user's code.

This is the single most important operational trap in this deployment: the
symptom of a _too-tight_ SSRF policy is a system that looks perfectly healthy and
executes nothing. Phase 3 must not re-introduce it, and must not "fix" it by
relaxing the protection.

## Decision

Keep `AP_NETWORK_MODE=STRICT`. Pin the worker network to an explicit subnet, give
the app a static address, and exempt exactly that one host — nothing wider.

- Worker subnet `10.213.248.0/24`, pinned in Compose.
- App at `10.213.248.10`, static. The app is the only container that must remain
  addressable as a callback target.
- `AP_SSRF_ALLOW_LIST=10.213.248.10` — one host, not the subnet, not a CIDR range.
- Workers get no static address, so replicas can be added and removed freely
  (ADR-010).
- `validate-config.mjs` rejects an allow-list entry wider than `/29` and rejects
  `STRICT` with an empty list, so neither over-relaxation nor the Phase 2
  dead-loop can reach a deployment silently.
- The exemption is recorded with a reason, an owner and a review date, and
  `validate-config.mjs` warns until that review date is documented.

## What must not change

The allow-list exists so that **internal callbacks succeed**, not so that internal
access is allowed in general. Anything that would widen it is a regression:

- Never add a database, Redis, object-storage or metadata address.
- Never exempt a whole subnet so that new pods "just work" — add the specific
  callback host instead.
- Never set `AP_NETWORK_MODE` to a permissive value to make a failing flow pass.
- Never let a test assert only that a run _succeeded_; the Phase 2 evidence
  asserts that the guard still denies the metadata service, the database and the
  filesystem, because a run that succeeds with a disabled guard is not a pass.

## Verification

- `P2-SEC-002` denies `169.254.169.254:80` (cloud metadata).
- `P2-SEC-004` denies `postgres:5432` (the database from inside a flow).
- `P3-032` asserts the worker connects using the internal address
  (`"apiUrl":"http://app/api/"`), which is the call the exemption exists for.
- `P3-029` asserts a Code step still executes and returns its output with the
  strict policy in force.

## Consequences

**Positive**

- The Phase 2 dead-loop cannot recur silently: an empty allow-list fails
  validation, and a missing exemption fails a test, not a customer's run.
- Adding worker replicas requires no firewall or allow-list change, because
  workers never accept inbound callbacks.
- The exemption is one host, so the SSRF surface added by this whole deployment
  is a single internal API endpoint.

**Negative / accepted risks**

- The app owns a fixed address in the worker subnet, so two stacks cannot share
  that subnet. The subnet is therefore documented as exclusive to this deployment.
- `STRICT` mode means every new legitimate internal call must be added
  deliberately. That is the intended cost: it converts a silent security
  regression into a loud operational failure.

## Operational note for whoever deploys this next

If runs fail with `INTERNAL_ERROR` while the worker is healthy and connected,
check `AP_SSRF_ALLOW_LIST` before anything else. That ordering is written into
`docs/phase-3/failure-recovery.md` because it cost Phase 2 a full debugging cycle.
