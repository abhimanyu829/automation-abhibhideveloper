# ADR-011 — Authentication and session design

- **Status:** Accepted and implemented
- **Phase:** 4
- **Date:** 2026-05-03
- **Supersedes:** none
- **Related:** ADR-012 (tenant/workspace model), ADR-013 (RLS), ADR-014 (MFA), ADR-015 (platform staff separation)

## Context

Phase 4 must give the platform an identity foundation that later phases (Activepieces adapter, embedded builder, marketplace, AI controls, billing, customer and admin portals) can trust. The constraints that shaped this decision:

- The stack is NestJS 12 on Express 5, raw `pg` with no ORM, PostgreSQL 18, Redis, and a Next.js 16 frontend. There is no authentication library in the repository and no user table before Phase 4.
- Cookies are the only credential the browser can hold safely: `localStorage` and `sessionStorage` are readable by any script that reaches the page, so a single XSS becomes account takeover.
- The runtime database role (`saas_app`) is deliberately unprivileged: no `CREATE`, does not own tables, `NOBYPASSRLS`. Row-level security is enforced by `FORCE`, so the application is bound by the same policies as anyone else.
- Tenant isolation must be provable at the database layer, not merely in service code.
- Two dependencies are missing and must not be simulated: an email provider and a git remote. Neither may be faked into a green status.

## Decision

### 1. Opaque, server-side sessions — not JWTs

A session is a row in `auth_sessions`. The client receives a 256-bit random secret (`generateSecret()`, base64url) in an `HttpOnly` cookie; the database stores only its SHA-256 (`token_hash`) plus the SHA-256 of a second, CSRF-specific secret.

Rejected alternatives:

- **Self-contained JWT access tokens.** They cannot be revoked before expiry without a denylist that reintroduces server-side state, so "revoke this session now" — required for logout-all, password reset, suspension, and privilege change — becomes a cache-invalidation problem. They also tempt clients into reading claims and treating them as authority.
- **Signed cookie sessions (`cookie-session`).** No rotation, no server-side revocation, and the whole session payload rides in every request.

An opaque secret plus a hashed row makes revocation a single `UPDATE`, makes rotation a single guarded `UPDATE`, and keeps the browser cookie meaningless to anything that cannot read the database row.

### 2. Hashing one-time secrets with SHA-256, not Argon2

Session secrets, CSRF secrets, email-verification tokens, password-reset tokens, invitation tokens and MFA recovery codes are all 256-bit (or ~60-bit for recovery codes) machine-generated values, hashed with SHA-256 before storage.

They are not human-chosen passwords: there is no dictionary to attack and guessing is infeasible, so a slow KDF buys no security. It would, however, tax every authenticated request — session validation happens on each one — and turn a cheap `pg` lookup into a CPU bottleneck. Passwords are a different problem and get Argon2id.

### 3. Argon2id for passwords, with a dummy-verification path

`@node-rs/argon2` (prebuilt binaries, no compilation on install) with the OWASP baseline: 19 MiB, `t=2`, `p=1`, 32-byte output. `verify()` never throws — a corrupt PHC string returns `false`, because a broken record must fail a login, not produce a 500. `verifyAgainstDummy()` spends identical work when no account matched, so login cannot be used to enumerate accounts by timing.

`needsRehash()` compares the stored PHC parameters against the current baseline so raising the cost later is a re-hash at next login rather than a flag day.

### 4. `otplib` for TOTP, seeds encrypted with AES-256-GCM

`otplib@13.6.0`, functional API (`generateSecret`, `generateSync`, `verifySync`, `generateURI`). The seed is sealed by `MfaSecretService` with AES-256-GCM, a random 12-byte nonce per row, and the key id plus purpose bound as associated data — so a ciphertext lifted from one row cannot be replayed into another column, and a key rotation can decrypt old rows while writing new ones under a new key id.

The key itself is required configuration with no default: a built-in default would be indistinguishable from a real key and would end up protecting real seeds.

### 5. CSRF: double-submit _bound to the session_

`cookie` and header must match **and** `hash(cookie)` must equal the hash recorded with the session at creation. Plain double-submit is defeated by any attacker who can write cookies on the victim's host (sibling subdomain, subdomain takeover, plain-HTTP interception): they choose the cookie and echo it. Binding to the server-side session closes that. Missing session hash is `session_mismatch`, never "allow". Origin is validated first, from `Origin` with a `Referer` fallback, against the configured allowlist; a wildcard never authorises a state-changing request. `@SkipCsrf()` skips the token check only — registration and login have no session yet but are still login-CSRF targets, so the origin check stays.

### 6. Distributed rate limiting in Redis, fail closed

A single Lua script per attempt (`INCR`, and `PEXPIRE` when the result is `1`) keeps count-and-expire atomic in one round trip, so a burst cannot all observe the same count and a later hit cannot extend a window that already started. Keys are namespaced `saas:rl:` and hash the email and IP, so no personal data appears in the cache.

If Redis is unavailable or not ready, the decision is `allowed: false, basis: 'store_unavailable'` — authentication never becomes unlimited because an infrastructure dependency is down. `/auth/me`-style reads and reads of public health endpoints stay available; the limiter only gates authentication and other sensitive operations.

### 7. Single authoritative mechanism

There is exactly one session mechanism. No second token system is introduced "for later", because two systems mean two revocation stories and at least one of them will be incomplete.

## Consequences

**Positive**

- Revocation, logout-all, suspension and password reset take effect immediately and everywhere, with one `UPDATE`.
- A database dump yields no usable credential: session secrets, reset tokens, verification tokens and recovery codes are stored only as hashes; TOTP seeds are encrypted with a key that is not in the database.
- Cookie theft via XSS is blocked by `HttpOnly`; CSRF is blocked by session-bound double-submit plus origin validation; fixation is blocked by always creating a new session at login.
- Every dependency choice is a maintained, licensed-free library, recorded here rather than inferred from `package.json`.

**Negative / accepted costs**

- A database read on every authenticated request. Measured acceptable for Phase 4; if it becomes the bottleneck, the fix is a short-lived cache in front of `auth_sessions` with explicit invalidation on revoke — not a switch to stateless tokens.
- Rate limiting requires Redis. With Redis down, authentication is refused rather than unbounded. That is a deliberate availability-for-security trade, and it is documented as such in the security runbook.
- No social login, SAML, SCIM or passkeys in Phase 4. The extension points are left clean and unimplemented rather than shown as disabled buttons.
- TOTP seed encryption introduces a key-rotation obligation: the configured key id must remain available while rows sealed under it exist. Documented in ADR-014 and the security runbook.

## Verification

Covered by `P4-SEC-001…028` (hashing, secrets, seed encryption), `P4-CK-001…015` (cookie attributes), `P4-CSRF-001…044` (session-bound CSRF, origin, planted-cookie attack), `P4-RL-001…021` (atomicity and fail-closed), plus the `REG`, `LOG`, `SES`, `VER`, `PWD` and `MFA` catalogue cases executed in the authentication suite. Results are recorded in `phase-4-test-results.md`.
