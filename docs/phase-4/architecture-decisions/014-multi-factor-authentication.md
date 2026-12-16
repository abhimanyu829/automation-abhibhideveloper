# ADR-014 — MFA: TOTP with sealed seeds and single-use recovery codes

- **Status:** Accepted and implemented
- **Phase:** 4
- **Date:** 2026-05-03
- **Related:** ADR-011 (sessions), ADR-015 (platform staff separation)

## Context

Phase 4 must offer multi-factor authentication that a customer can actually use, and must be able to require it for the accounts that can do the most damage. The constraints:

- No WebAuthn/passkey, SAML or SCIM in this phase, and no fake buttons for them.
- The TOTP seed is a long-lived shared secret: whoever reads it can generate valid codes for that account indefinitely. It is therefore the single most valuable field the platform stores.
- Recovery must exist, because a lost authenticator would otherwise mean a support escalation with no auditable path — and support-driven MFA reset is exactly the process that gets abused.
- MFA must not become a bypass: a half-finished enrolment, a replayed recovery code, or a "disable MFA" endpoint reachable with a stolen session would all be worse than no MFA.

## Decision

### 1. TOTP via `otplib`, seeds sealed with AES-256-GCM

`otplib@13.6.0`, functional API (`generateSecret`, `generateSync`, `verifySync`, `generateURI`). Codes are standard 6-digit, 30-second TOTP, so any authenticator app works and the URI carries the configured issuer.

Seeds are sealed by `MfaSecretService`: AES-256-GCM, a random 12-byte nonce per row, and the key id **plus purpose** bound as associated data (`mfa-totp-seed|v1`). The binding matters: without it, a ciphertext moved into another column or another purpose would still decrypt, which turns a database write primitive into credential forgery. With it, that move fails the tag check.

The key id is stored per row so a rotation can decrypt old rows while writing new ones under a new key id. The key itself is required configuration with no default — a built-in default is indistinguishable from a real key and would end up protecting real seeds.

### 2. Enrolment is not activation

`beginMfaEnrollment` seals a fresh seed and returns the `otpauth://` URI and a manual-entry key, but leaves MFA **disabled**. Only `confirmMfaEnrollment` with a valid code from that seed activates it, and only then are recovery codes issued — once, in that response, never retrievable again.

This ordering prevents the classic lock-out: a seed that was never successfully installed cannot become the only way into the account.

### 3. A half-authenticated session is a real state, not a flag in the client

When MFA is enabled, a correct password produces a session with `auth_level = 'primary'`, not full access. The session can do exactly one thing: complete the MFA challenge. `auth_level = 'mfa'` is set only after a valid TOTP or recovery code, and only then does the platform issue the privileged session (rotating the secret at the same time, per ADR-011).

`@RequireAuthLevel('mfa')` gates every sensitive operation, so a stolen password alone cannot reach anything meaningful. Nothing about this state lives in the browser: it is a column on `auth_sessions`.

### 4. Recovery codes: single-use, atomic, hashed

Ten codes, generated from a Crockford-style alphabet without look-alike characters (`i`, `l`, `o`, `u`), formatted `xxxx-xxxx-xxxx`. Only their SHA-256 is stored, and `used_at` is set with a guarded update — `update ... where used_at is null` — with `rowCount` checked, so two concurrent submissions of the same code cannot both succeed.

Consumption is therefore atomic at the database, not a read-then-write in Node. `MFA-086` is the test that proves it.

### 5. Every change requires step-up, and every change is announced

Enabling, disabling, and regenerating recovery codes all require a validated MFA factor or the current password. Disabling MFA with only a stolen session is refused. Old recovery codes are invalidated when new ones are issued, so a leaked list has a short life.

Each of these transitions writes an audit event and sends a notification that says what changed without including the new secret. If mail cannot deliver, the transition still completes — it is recorded and the user is told on next login; the notification is a courtesy, not a control.

### 6. Verification is rate-limited like any other credential

TOTP submission and recovery-code use go through the sensitive-operation limit (`AUTH_SENSITIVE_RATE_LIMIT_*`) in Redis, keyed by user and IP with both values hashed. A 6-digit code has only a million values, so unlimited attempts would be the whole vulnerability: the limit is what makes the second factor meaningful.

### 7. Policy for privileged accounts

Platform staff must satisfy MFA to complete a privileged sign-in (`MFA-090`). This is enforced in the platform authorisation path, not in the UI, and there is no unaudited bypass flag or hidden "support mode".

## Consequences

**Positive**

- Seed compromise requires both database access **and** the encryption key, and the associated-data binding prevents re-use across columns.
- A stolen password is not enough: the session it creates can only ask for a second factor.
- Recovery is auditable and self-service, so support never needs a path that resets MFA by hand.
- Concurrency cannot yield two valid uses of one recovery code.

**Negative / accepted costs**

- A key-rotation obligation: the configured key id must stay available while rows sealed under it exist. Rotation is a documented two-step (add new key id, re-seal lazily or in a batch, retire the old id), recorded in the security runbook.
- Users who lose both their authenticator and their recovery codes need an out-of-band identity check. There is no self-service bypass by design; the runbook defines the staffed process, it is audited, and platform staff cannot perform it without MFA themselves.
- TOTP is phishing-susceptible in a way WebAuthn is not. It is the right choice for a first implementation and the wrong final one; WebAuthn is a documented future extension and is not shown in the UI until it exists.
- Ten recovery codes is a compromise between usability and blast radius. Regeneration invalidates the rest.

## Verification

`MFA-076…090` catalogue cases plus `P4-SEC-020…028` (seal round-trip, fresh nonce per seal, tamper rejection on ciphertext/nonce/tag, cross-key refusal, incomplete record refused, 32-byte key enforcement), `P4-SEC-013…014` (code format and uniqueness), and the recovery-code concurrency test. Results are recorded in `phase-4-test-results.md`.
