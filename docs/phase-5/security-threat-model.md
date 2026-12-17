# Phase 5 — security threat model

Scope: the Activepieces integration boundary — the adapter, the identity/binding mapping, the embed
token service, the embed SDK path in the browser, and the SaaS routes in front of them.

This is a threat model for **what was built**, not for what a licensed deployment might later build.
Every "mitigation" below names the control and the test that exercises it; where a control cannot be
exercised because a licence, an ingress, or a vendor capability is absent, the threat says so instead
of claiming coverage. Threats that require a licensed instance to *test* are marked with the gate they
are waiting on.

Residual risk is stated per threat. No threat is marked "none": a control that has never met a live
adversary has an untested edge.

---

## 0. Assets

| Asset | Why it matters | Where it lives |
| --- | --- | --- |
| Activepieces project contents (flows, runs, connections) | Customer data and the credentials behind their integrations | Vendor database only |
| Embed signing private key | Mints tokens the vendor trusts; a leak allows session minting for any project | Secret manager; the DB holds a *reference* only |
| Platform / project API key | Would grant cross-project administrative reach | **Not present** — the edition has no such key and the deployment has none configured |
| SaaS session cookie | The only customer authentication | Browser; server-side session record |
| Tenant identity graph (tenant → workspace → binding, external identity) | Correct isolation between customers | SaaS database, FORCE RLS |
| Audit trail | Evidence that a refusal happened, and by whom | SaaS database |

## 1. Cross-tenant access

| # | Threat | Path | Impact | Mitigation | Test | Residual |
| --- | --- | --- | --- | --- | --- | --- |
| T1 | Guessed workspace id opens another tenant's automation | Crafted URL path | Cross-tenant read | `TenantGuard` resolves both selectors from the session's memberships; a foreign workspace is indistinguishable from a missing one | `P5-062`, `P5-068` | Low: the guard is shared with Phase 4 and tested there |
| T2 | Guessed flow/run id enumerates another tenant's resources | `/flows/:id`, `/runs/:id` | Existence oracle | The answer never depends on the id: the capability gate refuses first, identically for real and fabricated ids | `P5-135`, `P5-120` | Low today; **re-test when licensed**, because a licensed deployment reaches the lookup |
| T3 | Stale token survives a workspace switch | Two iframes, one component | Wrong project mutated | Component is keyed by `workspaceId`; the in-flight token request is aborted; route state resets | `P5-100`–`P5-102`, `P5-127` | Low |
| T4 | Role manipulation via the iframe | Iframe UI | Privilege escalation inside the project | Role comes from `mapSaasRoleToVendorRole(workspaceRole ?? tenantRole)`; the vendor receives the least-privileged expressible role; SaaS permissions are enforced server-side regardless | `P5-076`, `P5-070` | Medium: the vendor's UI cannot express every SaaS permission (see §7) |
| T5 | Foreign connection id selected | Association request | Cross-tenant credential use | Connection ids are metadata-only in this contract; no route accepts a connection id at all | `P5-154`, `P5-161` | Low today; revisit when a connection route exists |
| T6 | One project shared by unrelated tenants | Provisioning fallback | Complete isolation loss | `external_project_ref` is constrained null in every binding state; `isProvisioned` reads the reference, not the state name; no fallback path exists in code | `P5-046`, `P5-047`, `P5-045` | Low |

## 2. Token and key material

| # | Threat | Path | Impact | Mitigation | Test | Residual |
| --- | --- | --- | --- | --- | --- | --- |
| T7 | Private key exfiltration | Repo, logs, DB, bundle | Full embed forgery | Key material never enters the repo or the DB (`automation_signing_keys` holds `secret_ref` and a `kid`); resolver refuses non-environment-shaped refs; no key is bundled into the web app | `P5-176`, migrations 0009, `activepieces.signing-keys.ts` | Medium: the resolver's default reads env-shaped refs, so the deployment's secret-manager wiring is the real control |
| T8 | Algorithm confusion (`none`, HS256) | Forged token | Vendor accepts a token we would not sign | `signEmbedToken` exposes no algorithm parameter; header must be `RS256`; `verifyEmbedToken` refuses anything else | `P5-071`, `P5-085` | Low |
| T9 | `kid` confusion / unknown key | Forged header | Cross-key confusion | Token carries `kid`; the resolver looks up one active key; verification is bound to the key id | `P5-072`, `P5-078`, `P5-086` | Low |
| T10 | Replay of a captured token | Network/proxy | Session reuse until expiry | TTL 180 s default (30–600 accepted), `jti` present, expiry enforced at verification | `P5-077`, `P5-084` | Medium: replay inside the TTL window is possible; the vendor's own exchange is the only real clock |
| T11 | Token in logs or audit | Careless logging | Credential leak through support tooling | `describeEmbedTokenForLog` and `redactEmbedToken` exist; audit metadata is `sanitizeMetadata`-filtered; the mint logs metadata only | `P5-082`, `P5-083`, `P5-199` | Low |
| T12 | Issuance after revocation | Removed member requests a session | Continued access | Every mint re-resolves the SaaS session and permission **and** the membership; a removed member fails `resolveWorkspaceContext` | `P5-060`, `P5-061`, `P5-066` | Medium: an already-open iframe keeps working until its token expires — documented, not hidden (`embed-authentication.md` §revocation) |
| T13 | Rotation race | Retire old key while tokens in flight | Brief refusals | Single-active-key partial unique index; rotation is transactional (`rotateTo`) | `P5-087`, `P5-221` | Low |

## 3. Browser and iframe

| # | Threat | Path | Impact | Mitigation | Test | Residual |
| --- | --- | --- | --- | --- | --- | --- |
| T14 | XSS in the SaaS origin | Injected script | Token theft from memory | Only the CSP and application code; the token is never in storage or the DOM | `P5-183`, `P5-181` | Medium: this is the standard browser risk and Phase 5 does not change it |
| T15 | Clickjacking of the SaaS app | Frame | UI redressing | `frame-ancestors 'none'` | `P5-184` | Low |
| T16 | Malicious parent origin framing the builder | Foreign parent | Session riding | Not applicable: the vendor's `ALLOWED_EMBED_ORIGINS` is empty, and the SaaS does not frame the builder in a foreign page | — | Not applicable today |
| T17 | SDK substitution | Altered asset | Arbitrary code in the customer's browser | Exact-version URL, single CDN origin in `script-src`, no floating version | `P5-091`, `P5-092`, `P5-111` | Medium: no SRI, because a hash cannot be computed at build time for a runtime-fetched asset |
| T18 | CSP misconfiguration | Broadened policy to make an iframe load | Whole-origin trust | `frame-src` is the single approved origin or `'none'`; the SDK origin is added only when embedding is configured | `P5-110`, `P5-109`, `P5-112` | Low |
| T19 | `postMessage` origin confusion | Route callback | Crafted route drives SaaS navigation | Routes are parsed against an allowlist and rebuilt from validated parts; query strings are dropped entirely | `P5-121`, `P5-122`, `P5-130` | Low |

## 4. API boundary

| # | Threat | Path | Impact | Mitigation | Test | Residual |
| --- | --- | --- | --- | --- | --- | --- |
| T20 | SSRF via configured base URL | Operator misconfiguration or a compromised config | Internal network reach | Base URL is an origin, validated at startup; transport allowlists the host, refuses redirects to another host, bounds the response body | `P5-171`–`P5-174`, `P5-029` | Medium: DNS rebinding is mitigated by allowlisting, not eliminated |
| T21 | Arbitrary proxy path | `/activepieces/*` route | Internal API access from a browser | No proxy route exists; the adapter's operation set is closed (`health`, `flags`) | `P5-030`, `P5-016` | Low |
| T22 | Unbounded response or timeout | Hostile or broken vendor | Memory/thread exhaustion | `maxResponseBytes` and `timeoutMs` from validated config; retries bounded with backoff | `P5-019`, `P5-027`, `P5-032` | Low |
| T23 | Rate-limit abuse | Credential minting, listing | Quota exhaustion at the vendor | `sensitiveBucket` per user; vendor `429` mapped to `ACTIVEPIECES_RATE_LIMITED` with a retry hint | `P5-166`, `P5-167`, `P5-168` | Low |
| T24 | Vendor error text leaks internals | Any refusal | Information disclosure | Vendor status/message/correlation go to the structured log; the customer sees a stable code and a safe message | `P5-179`, `P5-203` | Low |

## 5. Execution and ingress boundary

| # | Threat | Path | Impact | Mitigation | Test | Residual |
| --- | --- | --- | --- | --- | --- | --- |
| T25 | Activating a webhook/schedule flow before Phase 3 Gate E | SaaS route or vendor UI | Traffic to an unverified origin; silent non-execution | Activation answers `409 PHASE3_INGRESS_NOT_READY`; the service also checks the operator switch and the ingress flag; no hidden activation path exists | `P5-139`–`P5-143` | Low in this deployment (nothing can activate); **re-test** once Gate E opens |
| T26 | Silently weakening `AP_NETWORK_MODE=STRICT` or `SANDBOX_CODE_ONLY` | Config drift | Sandbox escape | Phase 2 controls are untouched by Phase 5; the deployment config is unchanged | `P5-187`–`P5-190` (regression suite) | Low |
| T27 | Broadening SSRF to make a callback succeed | Emergency change | Internal exposure | Nothing in Phase 5 adds an allowlist entry; the ingress work belongs to Phase 3 | — | Watch item for the Phase 3 owner |

## 6. Audit and observability

| # | Threat | Path | Impact | Mitigation | Test | Residual |
| --- | --- | --- | --- | --- | --- | --- |
| T28 | A refusal happens unrecorded | Any denial | No forensic trail | `automation.embed_session.requested` is written for success, denial, and failure with a stable reason code | `P5-193`, `P5-194`, `P5-195` | Low |
| T29 | Audit metadata carries a secret | Rich metadata | Credential in the audit table | `sanitizeMetadata` redacts credential-shaped keys and bounds size | `P5-199`–`P5-201` | Low |
| T30 | Metrics cannot distinguish a licence denial from an outage | Shared counter | Wrong operational response | Separate counters: `activepieces_licence_denials_total` versus `activepieces_adapter_calls_total{outcome}` | `P5-202` (in `activepieces-resilience.test.ts`) | Low |
| T31 | Diagnostics leak configuration | A debug endpoint | Disclosure | No diagnostics route exists; `status`/`capabilities` require workspace membership and expose no secret or internal URL | `P5-203`, `P5-204` | Low by absence; a future platform route must use platform-staff authorization |

## 7. Threats accepted or deferred, stated plainly

1. **The iframe cannot enforce the SaaS RBAC model.** Vendor project roles are `ADMIN`, `EDITOR`,
   `VIEWER`. A SaaS `workspace_operator` maps to `VIEWER` and a `workspace_viewer` also maps to
   `VIEWER`: the vendor cannot distinguish them. The stronger check is therefore SaaS-side, and any
   operation the vendor would allow but SaaS forbids must be denied in SaaS — today there is no such
   operation, because every vendor-backed route refuses.
2. **Revocation is not instantaneous for an already-open iframe.** Short TTL plus refusing new
   mints is the control; the residual window is documented in `embed-authentication.md`.
3. **No alert destination exists.** Metrics and structured logs are emitted; delivery is BLOCKED and
   recorded in the carry-over register. No alert is claimed as delivered.
4. **The licensing question is unresolved.** Everything commercial is gated closed. A threat that
   requires a licensed instance is untested, and every such row above says which gate it waits on.

## 8. Verification summary

| Control family | Evidence |
| --- | --- |
| Isolation | `activepieces-workspace.test.ts` (foreign workspace, viewer denial), Phase 4 RLS suites |
| Gate ordering | `activepieces-workflow.test.ts`, `activepieces-connections.test.ts`, route suite |
| Token/key | `activepieces-embed-token.test.ts`, `automation-signing-keys.test.ts` |
| Browser/iframe | `apps/web/test/embed-sdk.test.ts`, `activepieces-embed.test.tsx` |
| API boundary | `activepieces-transport.test.ts`, `activepieces-resilience.test.ts` |
| Boundary guards | `automation-boundary.test.ts` (`APB-231`–`APB-235`) |

A threat model with no failing controls is a claim, not evidence. The honest statement is: the
controls above are implemented and tested **inside the closed gate**, and the rows that depend on a
licence or on Phase 3 remain untested and are marked as such.
