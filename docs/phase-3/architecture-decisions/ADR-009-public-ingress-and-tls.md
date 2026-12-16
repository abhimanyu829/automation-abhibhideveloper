# ADR-009 — Terminate TLS at a pinned reverse proxy, in front of the app

- **Status:** Accepted for the forwarding chain; **public DNS, trusted TLS and an external client are BLOCKED** (see §Status of each requirement)
- **Date:** 2026-12-15
- **Phase:** 3
- **Evidence:** `docs/phase-3/webhook-ingress.md`, `tests/webhooks/webhook.test.ts`, `docs/phase-3/test-results.md`
- **Related:** ADR-008 (callback boundary)

## Context

Phase 3 requires public HTTPS webhook ingress with real trigger→worker runs, and
explicitly forbids substituting localhost, a private Docker address, an untrusted
tunnel, or an HTTP-only endpoint for that proof.

What this project actually has:

| Requirement for "public HTTPS"                  | Available here                                     |
| ----------------------------------------------- | -------------------------------------------------- |
| A domain name                                   | **No** — no domain is owned for this build         |
| DNS control (A/AAAA record)                     | **No** — no registrar or zone access               |
| A publicly reachable host / IP                  | **No** — the stack runs on a developer workstation |
| A certificate authority (ACME or commercial)    | **No** — no ACME account, no purchased certificate |
| Cloud credentials to provision any of the above | **No** — blocked in Phase 1 and unchanged          |

So the public-facing half of this requirement cannot be satisfied by any amount of
engineering on this machine. The honest response is to build and verify the part
that _can_ be verified here — TLS termination, forwarding, header trust and
webhook execution end to end — and to mark the rest BLOCKED with an exact unblock
checklist, rather than to relabel `http://127.0.0.1:8080` as public HTTPS.

## Decision

1. **Terminate TLS at a reverse proxy in front of the app.** The app is never
   exposed directly and never terminates TLS itself. This keeps certificate
   handling, request-size limits, rate limiting and access logging in one place,
   and keeps the app container on the internal network.
2. **Pin the proxy by image digest**, exactly like the app, so the ingress tier is
   reproducible and the pinned-release guarantee is not quietly broken by a
   floating proxy tag.
3. **Trust forwarding headers only from the proxy.** The proxy sets
   `X-Forwarded-For`, `X-Forwarded-Proto` and `Host`; the app must not accept
   `X-Forwarded-*` from arbitrary clients, or a client could spoof HTTPS and
   bypass any future secure-cookie rule.
4. **Verify the chain, and label it precisely.** The locally verified chain is:
   HTTPS client → proxy (TLS terminated, certificate issued by a locally
   generated CA that the test client explicitly trusts) → app → real
   webhook-triggered run executed on a worker. This proves the forwarding and
   header behaviour is correct. It does **not** prove public DNS or publicly
   trusted TLS, and no document may claim it does.
5. **Keep the matrix honest.** The rows that require the public path
   (trusted-certificate validation, DNS resolution, an external client,
   ACME renewal) are recorded as **BLOCKED**, never PASS, and never satisfied by
   the loopback or local-CA result.
6. **Webhook authenticity is a supported feature, not a custom layer.** The
   webhook piece's own `authType` (`none` / `basic` / `header` / `hmac`) is the
   mechanism for verifying callers. The public deployment must not rely on URL
   obscurity: the webhook path contains the flow id, which is an identifier, not
   a secret.

## Unblock checklist (owner action required)

The public half becomes verifiable the moment these are supplied. Nothing else in
this ADR changes.

1. A domain or subdomain delegated to this deployment (e.g. `hooks.example.com`).
2. A DNS `A`/`AAAA` record pointing at the host that runs the proxy, with the
   record's TTL noted.
3. An ACME account or a certificate for that name, plus agreement on renewal
   (ACME `http-01` requires port 80 reachable; `dns-01` requires zone write
   access).
4. Inbound 443 (and 80 for ACME/renewal) reachable from the internet, or an
   owner-supplied load balancer that terminates TLS and forwards.
5. Confirmation of whether the owner terminates TLS at their load balancer
   (in which case the proxy runs TLS passthrough or plain HTTP on the internal
   network only) or wants this deployment to hold the certificate.

Each of these is an external dependency, not an engineering task. The
`webhook-ingress.md` runbook states where each one plugs in.

## What must not happen

- Do not claim webhook ingress is production-ready on the strength of a loopback
  or local-CA test.
- Do not expose the app port directly to bypass the proxy "temporarily".
- Do not accept a self-signed certificate as if it were publicly trusted, and do
  not disable certificate verification in a client to make a smoke test green.
- Do not put a webhook signing secret in the URL path or in a query string.

## Consequences

**Positive**

- The forwarding chain, header trust and TLS configuration are verifiable now,
  on this machine, with real trigger→worker runs behind them.
- The pinned-release guarantee extends to the ingress tier.
- The remaining gap is a short, explicit, owner-actionable list rather than a
  vague "needs production infrastructure".

**Negative / accepted risks**

- Until the owner supplies a domain and certificate, this deployment has no
  publicly reachable, publicly trusted webhook endpoint — and the Phase 3 gate
  for public HTTPS ingress stays **BLOCKED**, not passed.
- Running a proxy adds a component to operate: it must be included in backup,
  restart, health and rollback procedures (`deployment-runbook.md`,
  `rollback-runbook.md`).
