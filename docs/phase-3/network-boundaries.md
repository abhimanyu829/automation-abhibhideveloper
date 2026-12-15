# Network boundaries

Every trust boundary in this deployment, what crosses it, and how the boundary is
enforced. Companion to **ADR-008** (why the callback exemption exists) and
**ADR-009** (TLS termination).

---

## 1. Zone map

```
                     ┌─────────────────────────── host (developer workstation) ──────────────────────────┐
                     │                                                                                  │
  client / operator  │   ┌─────────────┐        ┌──────────────────────────────┐                         │
  ────────HTTP───────┼──►│  reverse    │───────►│  app  (control plane)        │                         │
  (loopback today)   │   │  proxy      │        │  127.0.0.1:8080 → :3000      │                         │
                     │   │  (TLS term) │        │  10.213.248.10  (static)     │                         │
                     │   └─────────────┘        └──────┬────────────┬──────────┘                         │
                     │   zone: ingress               │            │                                    │
                     │                               │            │  socket.io + /api (internal)       │
                     │                    ┌──────────┴─────┐  ┌───┴─────────┐  ┌──────────────────┐        │
                     │                    │ postgres       │  │ redis       │  │ object storage   │        │
                     │                    │ 127.0.0.1:55832│  │ :56379      │  │ 127.0.0.1:59000  │        │
                     │                    └────────────────┘  └─────────────┘  └──────────────────┘        │
                     │                            zone: state                                           │
                     │                               ▲            ▲                 ▲                           │
                     │                               │ (none)     │ (none)          │ (none)                    │
                     │                    ┌──────────┴────────────┴─────────────────┴──────────┐               │
                     │                    │  worker(s)   zone: execution  (no static IP)       │               │
                     │                    │  sandbox (Deno) — no network, no fs, no env         │               │
                     │                    └────────────────────────────────────────────────────┘               │
                     └──────────────────────────────────────────────────────────────────────────────────┘
```

Reading the diagram: the worker has **one** arrow in its direction (from the app,
over the socket) and **one** arrow out (to the app, for progress). It has no path
to PostgreSQL, Redis or object storage — those credentials are absent (ADR-007),
so the absence is enforced by configuration as well as by topology.

## 2. Published host ports

Only these are reachable from the host. Everything else is internal to the
Compose network.

| Port        | Service        | Purpose               | Exposure decision                                                 |
| ----------- | -------------- | --------------------- | ----------------------------------------------------------------- |
| 8080 → 3000 | app            | API + webhook ingress | Intended public entry point, behind the proxy                     |
| 55832       | postgres       | database              | **Loopback only** (127.0.0.1) — for backup/restore and inspection |
| 56379       | redis          | queue                 | **Loopback only** — for queue inspection                          |
| 59000       | object storage | run logs              | **Loopback only**                                                 |

All published ports bind `127.0.0.1`, never `0.0.0.0`, with the single exception
of the app port that the ingress path needs. Worker containers publish **no**
ports at all: a worker accepts no inbound traffic, which is why adding replicas
requires no firewall change.

## 3. The callback exemption (the one deliberate hole)

`AP_NETWORK_MODE=STRICT`, with `AP_SSRF_ALLOW_LIST=10.213.248.10` — the app's
address, and nothing else.

- The worker's subnet is pinned to `10.213.248.0/24`.
- The app holds a static address in that subnet because it is the only container
  that must be reachable _as a callback target_.
- Workers hold no static address, so they can be created and destroyed freely.
- `validate-config.mjs` rejects any allow-list entry wider than `/29`, and rejects
  `STRICT` with an empty list.

What the guard still denies, re-asserted by the regression suite:

| Target                                             | Result                | Test       |
| -------------------------------------------------- | --------------------- | ---------- |
| `169.254.169.254:80` (cloud metadata)              | denied                | P2-SEC-002 |
| `postgres:5432` (the database, from inside a flow) | denied                | P2-SEC-004 |
| `/etc/passwd` read from a Code step                | denied by the sandbox | P2-SEC-006 |
| sandbox environment access                         | denied by the sandbox | P2-SEC-007 |

**The trap this exemption exists to avoid:** in Phase 2 the allow-list was empty
under `STRICT`, so the worker's own progress flush was blocked, and _every run
failed with `INTERNAL_ERROR` while every health signal was green_. If runs fail
intermittently with that error and the worker is healthy, check
`AP_SSRF_ALLOW_LIST` first. Procedure: `failure-recovery.md` §3.

## 4. Webhook ingress path

```
client ──HTTPS──► proxy ──HTTP──► app:3000 ──(queue)──► worker ──► sandbox
                        └─ X-Forwarded-For / -Proto / Host
```

- The proxy terminates TLS (ADR-009) and is the only component exposed publicly.
- Forwarding headers are trusted **only** from the proxy. Anyone who can reach
  the app port directly could otherwise spoof `X-Forwarded-Proto: https`.
- The webhook URL shape is `/api/v1/webhooks/{flowId}` — the flow id is an
  **identifier, not a secret**. Caller authenticity comes from the webhook piece's
  own `authType` (`none` / `basic` / `header` / `hmac`), never from URL obscurity.
- `ANY /api/v1/webhooks/{flowId}` is asynchronous (returns without waiting);
  `/{flowId}/sync` waits and returns `408` on timeout; `/{flowId}/draft` and
  `/{flowId}/test` are for authoring and are not ingress.

## 5. Egress from executed code

Two independent layers, and they are not interchangeable:

| Layer      | Scope                                                               | Enforced by                              |
| ---------- | ------------------------------------------------------------------- | ---------------------------------------- |
| SSRF guard | _Piece_ HTTP traffic (piece actions/triggers making outbound calls) | `AP_NETWORK_MODE` + `AP_SSRF_ALLOW_LIST` |
| Sandbox    | Code steps                                                          | Deno permissions: no net, no fs, no env  |

A Code step cannot reach the network at all — the Deno denial ("Requires net
access to …") fires before the SSRF guard is reached. So the SSRF guard's job is
narrower than it looks: it governs piece traffic, and its most important
exemption is the worker's own callback.

## 6. Boundary rules that must not be relaxed

1. The worker never receives a database, Redis, object-storage, encryption or
   signing credential (ADR-007, asserted by P3-024/025/026).
2. The SSRF allow-list stays at one callback host; no subnet widenings, no
   permissive network mode to make a failing flow pass (ADR-008).
3. Stateful services bind loopback only.
4. Workers publish no ports and accept no inbound connections.
5. The app is not exposed directly once a proxy exists — no "temporary" direct
   exposure.
6. Forwarding headers are not accepted from anything but the proxy.
7. Webhook authenticity is not delegated to the URL.

Each of these has a test or a validation rule. A change that breaks one should
fail the suite rather than pass review.
