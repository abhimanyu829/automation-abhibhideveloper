# ADR-005 — Untrusted workflow code runs in the vendor sandbox, with STRICT egress and one pinned exemption

- **Status:** accepted
- **Date:** Phase 2
- **Supersedes:** none

## Context

Activepieces executes code that customers author. In this repository's threat
model, **workflow execution is untrusted code** — the same class of risk as a
user-supplied script, arriving from a tenant we do not control, running inside our
infrastructure. Two independent axes have to be decided:

1. **Execution isolation** (`AP_EXECUTION_MODE`):
   - `SANDBOX_CODE_ONLY` — a V8/isolated-vm-style sandbox with a per-isolate memory
     limit, no `require`, no filesystem. The vendor uses it for Activepieces Cloud,
     i.e. for the same multi-tenant problem. Unprivileged.
   - `SANDBOX_PROCESS` / `SANDBOX_CODE_AND_PROCESS` — process-level isolation that
     requires `CAP_SYS_ADMIN` / a privileged container. Not acceptable while
     Activepieces runs as root in a shared Docker daemon.
   - `UNSANDBOXED` — no isolation. Rejected at startup when `AP_EDITION=ee`
     (ADR-001), and rejected by our own validator.
2. **Egress control** (`AP_NETWORK_MODE`):
   - `UNRESTRICTED` (default) — an SSRF attempt from a flow can reach anything the
     worker can reach.
   - `STRICT` — installs an in-process SSRF guard that refuses non-unicast
     destinations (RFC1918, loopback, link-local, cloud metadata, non-unicast).
     The vendor documents it as **best-effort, defence in depth**, not a hard
     boundary — because it runs in the same process as the code it is meant to
     contain.

## Decision

**`AP_EXECUTION_MODE=SANDBOX_CODE_ONLY` and `AP_NETWORK_MODE=STRICT`,** with
exactly one SSRF exemption, and the exemption pins a single host.

### The sandbox

`SANDBOX_CODE_ONLY` is the only mode that is both multi-tenant-appropriate and
unprivileged, and it is the mode the vendor itself uses for its hosted multi-tenant
product. Measured behaviour of a Code step in this deployment:

| Attempt                                | Result                                                                                                                             |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `require('fs')` and read `/etc/passwd` | Refused: _"Requires read access to /etc/passwd … Only the step's own directory is readable by a code step in this execution mode"_ |
| Read `process.env`                     | Refused: _"Requires env access"_                                                                                                   |
| `fetch('http://169.254.169.254/…')`    | Refused: _"Requires net access to 169.254.169.254:80"_                                                                             |
| `fetch('http://postgres:5432/')`       | Refused: _"Requires net access to postgres:5432"_                                                                                  |

These are deno-style permission denials, which means code steps get **no network,
no filesystem, and no environment** by default in this mode. That is a strong
containment property and a genuine product limitation — recorded in
[known-issues-and-deferred-items.md](../known-issues-and-deferred-items.md),
because a tenant writing a Code step to call an API will not be able to.

### The one exemption, and why it is one host

STRICT blocks private ranges, and a Docker bridge network _is_ private. The worker
reaches the app over that network, so with an empty allow-list the worker's own
progress callbacks are blocked and **every run fails with `INTERNAL_ERROR`** while
everything still reports healthy (this was measured; see
[implementation-plan.md](../implementation-plan.md)).

The exemption is therefore structurally necessary, and the design makes it as
narrow as possible:

- the compose network is a dedicated `10.213.248.0/24` with **static** container
  addresses;
- `AP_SSRF_ALLOW_LIST=10.213.248.10` names **the app container only** — not a
  private range, not a subnet;
- `validate-config.mjs` refuses any allow-list entry wider than `/29`, and refuses
  `STRICT` with an empty list in this topology (the combination that cannot work);
- the app's address is the only internal service a worker needs, because execution
  bytes are proxied through the app (`AP_S3_USE_SIGNED_URLS=false`, ADR-004).

## Consequences

**Positive**

- Four concrete escape attempts were executed and all four were denied
  (P2-SEC-002/004/006/007) — this is evidence, not configuration reading.
- The configuration cannot regress silently: the validator fails closed on
  `UNSANDBOXED`, on process-sandbox modes, on `UNRESTRICTED`, on broad CIDRs, and
  on the empty-allow-list-plus-STRICT trap.
- Editing `.env` to disable the sandbox cannot start the stack.

**Negative / accepted, and the residual risk**

- **The exemption is address-based.** If the compose network is recreated with a
  different subnet, or a container is re-addressed, the worker loses its exemption
  and every run starts failing with `INTERNAL_ERROR`. Detection is documented in
  [monitoring-and-alerting.md](../monitoring-and-alerting.md); the fix is to
  re-pin the address, not to widen the range.
- **The SSRF guard is in-process.** Code that is merely _allowed_ to make network
  calls is not additionally sandboxed by it. The real egress boundary is the
  worker container's network reachability, which is why the worker publishes no
  ports, mounts no Docker socket, and runs without privileges
  (P2-SEC-013/014/015).
- **The image runs as root** (the vendor image declares no `User`). Not fixed by
  us — a `user:` override on the vendor image is unsupported and untested. What is
  enforced instead: `no-new-privileges`, no added capabilities, no host mounts, no
  Docker socket, and a sandbox that never executes code as a privileged process.
  Recorded as a residual risk to be re-evaluated when the deployment target is
  real.
- `SANDBOX_CODE_ONLY` costs a per-isolate memory ceiling
  (`AP_SANDBOX_MEMORY_LIMIT=1048576` KB) that a large payload can hit; that is the
  intended trade.

## Alternatives considered

| Alternative                                                          | Why not                                                                                   |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `UNSANDBOXED`                                                        | No isolation for untrusted multi-tenant code; refused at startup on `ee`                  |
| `SANDBOX_PROCESS`                                                    | Needs `CAP_SYS_ADMIN`/privileged — worse than the threat it mitigates                     |
| `UNRESTRICTED` egress                                                | Leaves cloud metadata and internal services reachable from flows                          |
| A broad allow-list entry (`10.0.0.0/8`) to "make it work"            | Turns the exemption into a blanket bypass; the validator now rejects it                   |
| Put the app behind a routable public hostname to avoid the exemption | Still private address space inside Docker; adds a dependency without removing the problem |

## Verification

- P2-SEC-001 (two cases) — `UNSANDBOXED` and `SANDBOX_PROCESS` are refused by the
  validator.
- P2-SEC-010 (two cases) — `UNRESTRICTED` is refused; `STRICT` with an empty
  allow-list is refused.
- P2-SEC-012 — a `/8` private CIDR in the allow-list is refused.
- P2-SEC-002/004/006/007 — the four attempted escapes, all denied by the sandbox.
- P2-SEC-013/014/015 — no container is privileged, none mounts the Docker socket,
  the worker publishes no port.
