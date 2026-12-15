# Edge, DNS, TLS, and network plan

Workstream K of the Phase 1 brief requires the domain/TLS/edge/network foundation to be **designed and
configurable now**, while the actual provisioning waits for a provider decision (ADR-0004, decision D2).

Nothing in this document is live. No domain has been registered, no DNS zone exists, no certificate has
been issued, and no edge provider has been chosen. Every item marked **NOT PROVISIONED** is an owner
action, not an engineering gap. The value of this document is that when the decision is made, the work
reduces to filling in values — no application code changes.

## 1. What already exists in the codebase

| Concern                    | Where it lives                                                  | Behaviour today                                                                                                                                                                           |
| -------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public API origin          | `API_PUBLIC_BASE_URL` (validated URL, may be unset)             | Drives HSTS on the API; never hard-coded in source                                                                                                                                        |
| Allowed browser origins    | `WEB_ALLOWED_ORIGINS` (comma list)                              | Explicit CORS allowlist; a wildcard is rejected outside development                                                                                                                       |
| Proxy trust                | `TRUST_PROXY` (boolean, default `false`)                        | When `true`, Express trusts exactly **one** hop (`trust proxy = 1`)                                                                                                                       |
| API security headers       | `apps/api/src/common/middleware/security-headers.middleware.ts` | `nosniff`, `X-Frame-Options: DENY`, `no-referrer`, CORP/COOP, `Cache-Control: no-store`, HSTS only when the public base URL is `https://`                                                 |
| Web security headers + CSP | `apps/web/next.config.ts` (`headers()`)                         | CSP built from the API origin, `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`; `upgrade-insecure-requests` and HSTS only in a production build with an HTTPS API origin |
| Database TLS               | `DATABASE_SSL=true`                                             | `rejectUnauthorized: true` — never `false`, so a self-signed or MITM certificate fails the connection                                                                                     |
| Local port bindings        | `compose.yaml`                                                  | PostgreSQL, Redis, and storage bind `127.0.0.1` only (`P1-INF-004`)                                                                                                                       |
| Diagnostic surface         | `ENABLE_DIAGNOSTICS` (rejected in production)                   | Internal-only detail; refused at parse time when `NODE_ENV=production`                                                                                                                    |
| API docs surface           | `ENABLE_API_DOCS` (rejected outside development/test)           | Swagger UI is never exposed by a staging or production configuration                                                                                                                      |

## 2. Intended hostnames (names, not registrations)

Two hostnames are enough for Phase 1 and for Phase 2 development. Both are configuration, not source.

| Purpose                | Example shape                                  | Configured by                                     | Status                                 |
| ---------------------- | ---------------------------------------------- | ------------------------------------------------- | -------------------------------------- |
| Public web application | `app.<chosen-domain>`                          | `WEB_ALLOWED_ORIGINS`, `NEXT_PUBLIC_API_BASE_URL` | **NOT PROVISIONED** — domain undecided |
| Public API             | `api.<chosen-domain>`                          | `API_PUBLIC_BASE_URL`, `WEB_ALLOWED_ORIGINS`      | **NOT PROVISIONED** — domain undecided |
| Staging variants       | `app.staging.<domain>`, `api.staging.<domain>` | same variables in the `staging` environment       | **NOT PROVISIONED**                    |

Using separate hostnames (rather than a single origin with a path prefix) keeps CORS explicit and lets
the API be protected independently by the edge. It is also the shape that survives the later move to a
customer-facing custom domain, because the web app talks to the API through one configured origin.

Do **not** hard-code any of these hostnames in source. If a future template needs the origin, it reads
the validated configuration.

## 3. Required DNS records (to be created only after the domain decision)

| #   | Type                  | Name                                                        | Target                             | Proxy/TTL                                      | Purpose                                                                |
| --- | --------------------- | ----------------------------------------------------------- | ---------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------------- |
| 1   | `A`/`AAAA` or `CNAME` | `app`                                                       | Edge or hosting provider's ingress | Provider default proxy; TTL 300 while settling | Web application                                                        |
| 2   | `A`/`AAAA` or `CNAME` | `api`                                                       | Same ingress, separate host rule   | As above                                       | API                                                                    |
| 3   | Same as #1/#2         | `app.staging`, `api.staging`                                | Staging ingress                    | As above                                       | Staging isolation                                                      |
| 4   | `TXT`                 | `_dmarc`, plus `SPF`/`DKIM` when transactional email exists | —                                  | 300                                            | Deferred: no email sending in Phase 1                                  |
| 5   | `CAA`                 | `@`                                                         | The chosen certificate authority   | 300                                            | Restricts which CA may issue for the domain — add when the CA is known |

Records 1–3 are the mandatory set. Record 5 is recommended the moment a real domain exists: without CAA,
any CA can issue for the domain.

Certificate validation records (whatever the provider requires — typically a `CNAME` per hostname) are
created by the provider when the certificate is requested; they are not listed here because their exact
names are provider-specific.

## 4. TLS design

- **Termination point:** the edge/provider ingress. The application receives plain HTTP on its private
  network interface only; it never terminates public TLS itself in Phase 1.
- **Certificate:** provider-managed (ACME or provider CA), auto-renewing. No certificate files in the
  repository, the image, or the deployment manifest, and no self-signed certificate in staging.
- **Protocol floor:** TLS 1.2, preferring 1.3. Configure at the edge; document the actual setting when a
  provider is chosen.
- **Redirect:** every plain-HTTP request to a public hostname is redirected to `https` with a permanent
  redirect. This lives at the edge, not in the app, so a misconfigured client cannot reach an unencrypted
  endpoint by skipping the app.
- **`upgrade-insecure-requests`** is already in the web CSP for production builds; it complements the edge
  redirect for browser-originated subresource requests.
- **Service-to-service TLS:** PostgreSQL, Redis, and object storage use TLS whenever they are not on the
  same private network as the application. `DATABASE_SSL=true` enforces verification.

## 5. HSTS policy — deliberately conservative

HSTS is **not** enabled by default and must not be preloaded in Phase 1.

| Stage                                  | Header                                           | Gate                                                               |
| -------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------ |
| Today (local, no domain)               | none                                             | `API_PUBLIC_BASE_URL` is unset or `http://`                        |
| Staging with a real certificate        | `max-age=31536000; includeSubDomains`            | `API_PUBLIC_BASE_URL` starts with `https://`                       |
| After 30 days of clean HTTPS operation | unchanged; consider a short `max-age` ramp first | Owner decision                                                     |
| Preload list                           | **never in Phase 1**                             | Requires a stable, permanent domain and an explicit owner sign-off |

Both implementations already follow this: the API enables HSTS only when the configured public base URL
is HTTPS, and the web app only in a production build whose API origin is HTTPS. Neither emits `preload`,
because a preload entry is effectively irreversible — it is baked into browsers for a year and cannot be
undone by removing the header.

`includeSubDomains` is safe only if every subdomain (including `staging`) serves HTTPS. Confirm that
before enabling it on the apex; otherwise scope HSTS to the exact hostnames.

## 6. Trusted proxy handling

The API never trusts forwarded headers by default: `TRUST_PROXY=false` means `X-Forwarded-For`,
`X-Forwarded-Proto`, and `X-Forwarded-Host` from the internet are ignored, so a client cannot spoof its
own address.

| Setting             | Meaning                   | Correct for                                            |
| ------------------- | ------------------------- | ------------------------------------------------------ |
| `TRUST_PROXY=false` | Ignore forwarded headers  | Local development, any direct exposure                 |
| `TRUST_PROXY=true`  | Trust exactly **one** hop | One platform ingress/load balancer in front of the API |

`TRUST_PROXY=true` sets `trust proxy` to `1`, not `true`. With `trust proxy: true` Express trusts the
entire forwarded chain, which lets a client prepend a forged address and defeat per-IP rate limiting or
audit logging later. If a future topology adds a second hop (edge → internal load balancer → app), the
setting must become an explicit CIDR list rather than a bigger number; that is a code change plus an ADR,
and it is not needed now.

Only enable `TRUST_PROXY` when the API is genuinely behind the ingress and cannot be reached directly.
If both paths exist, the direct path bypasses all proxy-level controls.

## 7. Ingress and egress matrix

| Flow                   | Source → destination            | Port                                     | Phase 1 status                         |
| ---------------------- | ------------------------------- | ---------------------------------------- | -------------------------------------- |
| Public web/API traffic | Internet → edge                 | 443, 80 (redirect only)                  | **NOT PROVISIONED**                    |
| Edge → web app         | Edge → web container/instance   | 3000 (private network)                   | Local only today                       |
| Edge → API             | Edge → API instance             | 3001 (private network)                   | Local only today                       |
| API → PostgreSQL       | API → database                  | 5432, TLS                                | Local container (loopback)             |
| API → Redis            | API → cache                     | 6379, TLS in staging/production          | Local container (loopback)             |
| API → object storage   | API → storage endpoint          | 443 (S3 API)                             | Local container (loopback, path-style) |
| Operators → database   | Bastion/VPN or provider console | 5432                                     | **NOT PROVISIONED** — never public     |
| API → OTLP collector   | API → collector endpoint        | 4317/4318, only when `OTEL_ENABLED=true` | Disabled                               |

Rules that must hold in every remote environment:

- PostgreSQL, Redis, and the object-storage API are reachable **only** from the application's private
  network and from an approved operator path. No public listener, no `0.0.0.0` binding.
- Ingress accepts only 80 and 443 from the internet. Nothing else.
- Egress is restricted to the dependency endpoints, the container registry, the telemetry collector (if
  enabled), and the Activepieces host once it exists. Everything else is denied; the Phase 1 state is
  "no egress policy yet, documented as a gap" rather than an implicit allow-all.
- Administrative interfaces (storage console, database console, Redis CLI) are never exposed publicly.

## 8. Edge responsibilities

The edge is a distinct layer with its own controls. In Phase 1 those controls are **not implemented** —
the application exposes extension points and the report records the gap.

| Control                           | Where it belongs                          | Phase 1 state                                                                                             |
| --------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| WAF (OWASP rule set)              | Edge provider                             | Not provisioned — no provider chosen                                                                      |
| DDoS absorption                   | Edge provider                             | Not provisioned                                                                                           |
| Rate limiting (per IP, per route) | Edge preferred; app middleware acceptable | App-side extension point only; no arbitrary limits are applied today because they can break health checks |
| Bot management                    | Edge provider                             | Not provisioned                                                                                           |
| TLS termination and redirect      | Edge provider                             | Configured in code, not deployed                                                                          |
| Request size limits               | Application                               | Implemented: `HTTP_BODY_LIMIT` + the body-parser error handler                                            |
| Request timeouts                  | Application and edge                      | Implemented: `HTTP_REQUEST_TIMEOUT_MS`, plus `headersTimeout` derived from it                             |
| IP allowlisting for admin paths   | Edge                                      | Deferred — there are no admin paths yet                                                                   |

When the edge provider is chosen, record the concrete throttle and WAF rule settings in the ADR that
closes decision D2. Do not describe a control as "enabled" until a request proves it.

## 9. Network verification that Phase 1 can actually perform

These are the checks that exist today, and each one is a real assertion rather than an intention:

| Concern                                  | Test ID                              | What it asserts                                                          |
| ---------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------ |
| Local services are not publicly bound    | `P1-INF-004`                         | Compose publishes 127.0.0.1 only                                         |
| CORS refuses unapproved origins          | `P1-API-010`, `P1-CFG-008`           | No wildcard; disallowed origin gets no allow-origin header               |
| CORS serves the approved origin          | `P1-API-009`                         | Exact origin echoed with credentials                                     |
| HSTS is not emitted without HTTPS        | `P1-API-*` header assertions         | No `Strict-Transport-Security` when the base URL is not HTTPS            |
| Web CSP is not permissive                | `P1-WEB-011`                         | No wildcard script source, no `unsafe-eval`, no untrusted HTML rendering |
| Secrets never reach the browser          | `P1-WEB-010`                         | Built assets contain no secret-looking configuration                     |
| Proxy headers are not trusted by default | `TRUST_PROXY` default + `P1-CFG-010` | No development default activates silently                                |
| Database TLS cannot be downgraded        | `P1-CFG-005`                         | `DATABASE_SSL` maps to a verifying connection                            |

## 10. Provisioning checklist (owner + engineer, in order)

1. Owner: choose provider, region, domain, and registry (ADR-0004, D2).
2. Register the domain and create the zone. Add the CAA record for the chosen CA.
3. Create staging and production ingresses, each with its own certificate.
4. Create DNS records 1–3 above and wait for certificate validation.
5. Set `API_PUBLIC_BASE_URL` and `WEB_ALLOWED_ORIGINS` to the real HTTPS origins in the secret store.
6. Confirm HTTP→HTTPS redirect and that HSTS appears only on HTTPS.
7. Set `TRUST_PROXY=true` **only** after the API is unreachable except through the ingress.
8. Restrict ingress to 80/443 and confirm the database/cache/storage have no public listener.
9. Attach the WAF rule set and request throttles at the edge; record them in the ADR.
10. Re-run `pnpm check`, then the staging smoke test in `deploy-staging.yml`, and record the result.

Steps 1–4 and 9 cannot be completed without the owner's provider decision. Steps 5–8 and 10 are
configuration plus verification and can be done the same day the provider exists.

## 11. What this document deliberately does not claim

- No domain, DNS record, certificate, HSTS deployment, WAF rule, or DDoS protection is live.
- No staging or production URL exists to probe.
- No IP allowlist, mTLS, or service mesh is designed; none is needed at this stage.
- Rate limiting is an extension point, not a working control (`docs/security/phase-1-security-baseline.md`
  lists it as an open finding with the same severity).
