# Phase 4 — Security runbook

- **Audience:** whoever is on call when identity, tenancy or session behaviour looks wrong
- **Assumes:** this checkout, Docker Compose infrastructure (`compose.yaml`), and access to
  `MIGRATION_DATABASE_URL`
- **Related:** `phase-4-architecture.md`, `phase-4-api-contract.md`,
  `phase-4-migration-runbook.md`, `phase-4-known-issues.md`, ADR-011 … ADR-015

No real secret appears in this document. Every value is a placeholder: `<session-id>`,
`<user-uuid>`, `<tenant-uuid>`, `<new-password>`, `<operator-uuid>`.

---

## 0. Before any procedure

### 0.1 Connect

```bash
# Operator SQL. The migration role owns the schema and is NOSUPERUSER NOBYPASSRLS.
psql "$MIGRATION_DATABASE_URL"
```

PowerShell: `psql $env:MIGRATION_DATABASE_URL`.

Docker fallback when no client is installed:

```bash
docker exec -it saas-postgres psql "$MIGRATION_DATABASE_URL"
```

### 0.2 Which tables need a transaction context

Row-level security is `ENABLE` + `FORCE` on seven tables
(`apps/api/migrations/0004_row_level_security.sql`). Procedures that touch them must set the
transaction-local context first, or they will update zero rows — silently, because a policy that
hides a row makes an `UPDATE` match nothing rather than raise (ADR-013 §6).

| Tenant-owned (**needs context**)  | Global (no RLS, plain SQL is enough)                                     |
| --------------------------------- | ------------------------------------------------------------------------ |
| `tenants`                         | `users`                                                                  |
| `tenant_memberships`              | `user_security`                                                          |
| `workspaces`                      | `mfa_recovery_codes`                                                     |
| `workspace_memberships`           | `auth_sessions`                                                          |
| `invitations`                     | `email_verification_tokens`                                              |
| `audit_events`                    | `password_reset_tokens`                                                  |
| `automation_environment_bindings` | `roles`, `permissions`, `role_permissions`, `platform_staff_memberships` |

The context pattern, matching `apps/api/src/database/transaction.ts` exactly (both keys, `'…'`
for absent, transaction-local):

```sql
begin;
select set_config('app.user_id', '<operator-uuid>', true),
       set_config('app.tenant_id', '<tenant-uuid>', true);   -- '' when a tenant is not in play
-- … statements …
commit;
```

`FORCE` binds the table owner too, so this pattern is required even for the migration role. Only
a superuser or a `BYPASSRLS` role bypasses the policies, and using one here is a policy violation,
not a shortcut.

### 0.3 Record what you did

Every procedure below ends with an audit row where the table permits it. `audit_events` is
append-only (trigger `audit_events_no_update_or_delete` raises `insufficient_privilege`), so a
mistake is corrected by a new event, never by editing.

```sql
-- inside the same transaction and context as the change
insert into audit_events
  (actor_type, actor_id, tenant_id, action, target_type, target_id, outcome, metadata)
values
  ('platform_staff', '<operator-uuid>', '<tenant-uuid-or-null>',
   'ops.incident.session_revoked', 'session', '<session-id>', 'success',
   jsonb_build_object('reason', 'incident', 'ticket', '<ticket-ref>'));
```

Operator SQL is not authenticated by the API, so `actor_type='platform_staff'` here is an
attestation, not proof. Keep the ticket reference in `metadata`; that is the thing an
investigation can reconcile.

### 0.4 Suspend first, investigate second

If you are deciding between "revoke the session" and "suspend the account", suspend. Suspension
is checked before expiry on every request (`evaluateSession` in
`apps/api/src/auth/session.service.ts` refuses a session whose `users.status` is not `active`),
so it takes effect immediately and needs no cookie handling.

---

## 1. Revoke one session

1. Identify the session id. Either from the user's report, or:

   ```sql
   select id, user_id, created_at, last_seen_at, client_label, auth_level
     from auth_sessions
    where user_id = '<user-uuid>' and revoked_at is null
    order by last_seen_at desc;
   ```

2. Revoke it. Both columns must be set together — the constraint
   `auth_sessions_revocation_complete` refuses a timestamp without a reason.

   ```sql
   update auth_sessions
      set revoked_at = now(), revoked_reason = 'incident_revoke'
    where id = '<session-id>'
      and revoked_at is null;
   ```

3. Confirm. `UPDATE 1` means the session is dead on the next request; the client will get
   `SESSION_EXPIRED` (401) and drop its cookie.

   ```sql
   select id, revoked_at, revoked_reason from auth_sessions where id = '<session-id>';
   ```

4. Record it (§0.3).

Do not delete the row. `auth_sessions_user_idx` and `auth_sessions_idle_idx` are partial on
`revoked_at is null`, so a revoked row costs nothing and is evidence.

---

## 2. Revoke all sessions for a user

```sql
update auth_sessions
   set revoked_at = now(), revoked_reason = 'incident_revoke_all'
 where user_id = '<user-uuid>'
   and revoked_at is null;

select count(*) from auth_sessions where user_id = '<user-uuid>' and revoked_at is null;
-- expected: 0
```

The API equivalent is `POST /api/v1/auth/logout-all`, which requires an `auth_level='mfa'`
session of that account. Use the API when the user is cooperating (it also writes the audit
row); use SQL when they are not.

`reason` is a free-text column, but keep the vocabulary stable: `logout`, `logout_all`,
`password_reset`, `password_change`, `revoked_by_user`, `superseded_by_login`,
`incident_revoke`, `incident_revoke_all`, `email_reverification`, `mfa_reset_operator`.

---

## 3. Suspend an account and confirm sessions die

1. Suspend:

   ```sql
   update users
      set status = 'suspended', updated_at = now()
    where id = '<user-uuid>';
   ```

   `users_status_valid` allows `pending_verification`, `active`, `suspended`,
   `deletion_pending`. `deletion_pending` behaves identically for access: `login` refuses both
   with `ACCOUNT_SUSPENDED`, and `evaluateSession` refuses a live session for any status other
   than `active`.

2. Confirm the sessions are unusable. They will still look live in the table — this is expected,
   because the check is on the joined `users.status`, not on `revoked_at`:

   ```sql
   select s.id, s.revoked_at, u.status
     from auth_sessions s join users u on u.id = s.user_id
    where s.user_id = '<user-uuid>' and s.revoked_at is null;
   ```

   Every row must show `status = 'suspended'`. If any shows `active`, the suspension did not
   commit — re-read the `UPDATE` output.

3. Optionally revoke as well (§2), so the rows stop counting toward live-session listings.

4. Verify from the edge: sign in as that account must return `ACCOUNT_SUSPENDED` (403) **after**
   a correct password, and an existing session must return `ACCOUNT_SUSPENDED` (403), not a 500.

5. Unsuspend only after the incident is closed: `update users set status='active', updated_at=now()
where id='<user-uuid>';`. Re-verification is not required; `email_verified_at` was untouched.

---

## 4. Suspend a tenant

Tenant suspension is what removes access for a whole customer without touching their accounts.

1. Suspend, inside a transaction with the tenant as context:

   ```sql
   begin;
   select set_config('app.user_id', '<operator-uuid>', true),
          set_config('app.tenant_id', '<tenant-uuid>', true);

   update tenants set status = 'suspended', updated_at = now()
    where id = '<tenant-uuid>';
   -- expect UPDATE 1

   commit;
   ```

   Do **not** set `status='closed'` for a suspension: `tenants_closed_consistent` requires
   `closed_at` to be non-null exactly when the status is `closed`, and closing is a separate,
   owner-level decision (`tenant.close`).

2. Confirm:

   ```sql
   begin;
   select set_config('app.user_id', '<operator-uuid>', true),
          set_config('app.tenant_id', '<tenant-uuid>', true);
   select id, status, closed_at from tenants where id = '<tenant-uuid>';
   commit;
   ```

3. What happens next, from `apps/api/src/authorization/authorization.service.ts`:
   `resolveTenantContext` still resolves the membership, then `buildTenantContext` refuses with
   `AuthorizationDeniedError('tenant_not_active')` → 403. Every tenant-scoped route therefore
   denies on the next request; no session has to be touched.

4. Caveat that matters operationally: the tenant row's own SELECT policy
   (`tenants_select`) requires `id = app_current_tenant_id() or an active membership`, so a
   suspended tenant is still visible to its members. That is intentional — the customer can see
   the state they are in — and it means "no such tenant" is not the expected symptom. The
   expected symptom is a 403, not a 404.

5. Reverse it knowingly: reactivation cannot be driven through a tenant context at all, because
   `resolveTenantContext` refuses a tenant that is not `active`, so no permission check can be
   established for the operation that undoes the suspension. `apps/api/src/tenancy/lifecycle.ts`
   therefore gates it on the **role** `tenant_owner` (`TENANT_RECOVERY_ROLE`), not on a
   permission: an administrator may suspend, only an owner may reactivate
   (`apps/api/src/tenancy/tenant.service.ts` `reactivateTenant`). Those services are not exposed
   over HTTP in this build (`phase-4-api-contract.md` §8), so today the operator SQL above with
   `status = 'active'` is the only path — and it bypasses the owner-role check, which is why it
   belongs in an incident record with an approver.

6. Close (retire) a tenant only through a closure process. No tenant-close endpoint or service
   exists: `canTransitionTenantStatus` refuses `closed` in both directions, and
   `tenants_closed_consistent` ties the status to `closed_at`. Closing today is an operator
   action with the migration role that must set both columns in one statement.

---

## 5. Force re-verification of email

1. Revoke the proof and every session that was established on it:

   ```sql
   begin;
   update users
      set email_verified_at = null,
          status = case when status = 'active' then 'pending_verification' else status end,
          updated_at = now()
    where id = '<user-uuid>';
   commit;

   update auth_sessions set revoked_at = now(), revoked_reason = 'email_reverification'
    where user_id = '<user-uuid>' and revoked_at is null;
   ```

   The `case` matters: `confirmEmailVerification` only advances a status **out of**
   `pending_verification`, so leaving a suspended account as `suspended` keeps it suspended when
   the new link is used. Writing `'active'` unconditionally in verification code is the exact bug
   the code avoids (`apps/api/src/auth/auth.service.ts`, the comment above the `update users`
   statement).

2. Send a new link. Either the user calls `POST /api/v1/auth/email/verification/request`, or an
   operator does it for them — the endpoint is public and answers `202 {status:"accepted"}` for
   any input:

   ```bash
   curl -i -X POST https://<api-host>/api/v1/auth/email/verification/request \
     -H 'content-type: application/json' -H 'origin: https://<web-host>' \
     -d '{"email":"<user-email>"}'
   ```

   The `origin` header is required: `CsrfGuard` runs on this route and validates it even though
   `@SkipCsrf()` disables the token comparison.

3. Expect login to be refused with `EMAIL_UNVERIFIED` (403) until the link is used, and the
   previous link to stop working the moment a new one is issued (superseded in the same
   transaction).

4. If the mail cannot be delivered, the request answers 503 and writes
   `auth.email.verification_requested` with `outcome='failure'` and a `metadata.reason` of
   `unavailable_disabled`, `unavailable_not_configured`, `failed_rejected`, `failed_timeout` or
   `failed_transport_error`. In this environment that is the normal case — see §10.

---

## 6. Rotate the MFA encryption key

### 6.1 The constraint the code actually imposes

Read this before planning the rotation, because it is the whole problem:

- `MfaSecretService` (`apps/api/src/auth/mfa-secret.service.ts`) holds **exactly one** key and
  one key id from configuration (`AUTH_MFA_ENCRYPTION_KEY`, `AUTH_MFA_ENCRYPTION_KEY_ID`).
- The key id and the purpose are bound as AES-GCM associated data: `mfa-totp-seed|<keyId>`.
- `open()` throws when `keyId !== configured keyId`, and throws when the tag fails.
- `AuthService.openSealed` (`apps/api/src/auth/auth.service.ts`) maps any such throw to `null`
  and refuses the attempt — it never reads a broken seed as "no MFA configured".
- There is **no** key ring, no `previous key id` list, no lazy re-seal and no batch re-seal job
  anywhere in the tree.

Consequences, stated plainly:

1. Changing `AUTH_MFA_ENCRYPTION_KEY_ID` (or the key) makes **every existing seed
   unreadable** with the old id no longer configured. TOTP verification then fails for every
   enrolled account: `POST /api/v1/auth/mfa/verify` answers `MFA_INVALID` and a TOTP step-up
   fails.
2. Recovery codes keep working: they are SHA-256 hashes in `mfa_recovery_codes`, independent of
   the key. Every enrolled account has up to 10, minted at enrolment and replaced only on
   explicit regeneration.
3. Password step-up keeps working, so an affected user can still reach
   `POST /api/v1/auth/mfa/disable` with their password.
4. Reverting the environment to the previous key **and** previous key id restores access
   immediately. That is the only rollback, and it is why the old key must be retained until the
   rotation is finished.

### 6.2 Procedure

1. Confirm how many accounts are affected:

   ```sql
   select totp_secret_key_id, count(*) as enrolled
     from user_security
    where mfa_enabled = true
    group by totp_secret_key_id;
   ```

   Anything not on the current `AUTH_MFA_ENCRYPTION_KEY_ID` is already unreadable and should be
   treated as an open incident.

2. Confirm every enrolled account still has live recovery codes, because they are the only
   second factor that survives the switch:

   ```sql
   select u.id, count(c.id) as live_codes
     from user_security u
     left join mfa_recovery_codes c on c.user_id = u.id and c.consumed_at is null
    where u.mfa_enabled = true
    group by u.id
   having count(c.id) = 0;
   ```

   Any row returned is an account that will be locked out of its second factor by the rotation.
   Ask that user to regenerate codes (`POST /api/v1/auth/mfa/recovery-codes/regenerate`, reads
   §4.9 of the API contract) before you continue.

3. Take a backup — `pnpm db:backup`. The sealed columns are opaque ciphertext; the backup is for
   the rest of the incident, not for reading seeds.

4. Announce the window. Every enrolled user needs one of: a recovery code in hand, or a
   re-enrolment afterwards.

5. Set the new material and redeploy:

   ```bash
   # 64 lowercase hex characters = 32 bytes; generate, never reuse example values
   AUTH_MFA_ENCRYPTION_KEY=<64-hex-chars>
   AUTH_MFA_ENCRYPTION_KEY_ID=<new-key-id>
   ```

   A key that does not decode to exactly 32 bytes fails at process start
   (`MfaSecretService` constructor) and the configuration validator refuses a value that is not
   64 hex characters, so a bad value is a boot failure rather than a runtime surprise.

6. Re-enrol, per affected account, in this order — it needs no operator SQL:

   1. sign in with the **recovery code** at `POST /api/v1/auth/mfa/verify`;
   2. `POST /api/v1/auth/mfa/disable` with the **password** as step-up (a TOTP code is no longer
      usable);
   3. `POST /api/v1/auth/mfa/enrollment` then `…/enrollment/confirm` to enrol under the new key.

   Re-enrolment is refused while a factor is active (`MFA_INVALID` with `already_enrolled`), which
   is why step 2 is mandatory.

7. Users who are mid-enrolment when you switch are unaffected in the durable sense: an
   unconfirmed seed lives in Redis for 600 seconds only, and an unreadable parked seed simply
   makes `…/enrollment/confirm` answer `MFA_INVALID` with `no_pending_enrolment`. They restart
   enrolment.

8. Verify: `select distinct totp_secret_key_id from user_security where mfa_enabled = true;` must
   return exactly the new id (plus any rows you have not migrated — decide whether leaving them
   unreadable is acceptable, and if not, they must re-enrol).

9. Only after step 8 may the old key be destroyed. Until then it is the rollback.

---

## 7. Recover an account whose MFA device is lost

1. **First line: recovery codes.** `POST /api/v1/auth/mfa/verify` accepts one code, spends it
   (`consumed_at` set by a guarded `UPDATE`, so it cannot be replayed or double-spent), and
   upgrades the session to `auth_level='mfa'`.

2. **Regenerate the set** immediately afterwards, so the remaining codes are replaced rather than
   slowly drained: `POST /api/v1/auth/mfa/recovery-codes/regenerate` with the password or a
   current TOTP code as step-up.

3. **If the codes are also lost: there is no admin bypass in this code.** Be direct about this
   with the user and with anyone asking for "support mode":

   - no endpoint, service method or permission disables another account's MFA;
   - no permission in the catalogue grants it (`apps/api/migrations/0003_access_catalogue.sql`);
   - platform staff cannot read `user_security` through the API, and the application role cannot
     grant itself anything (`0004` revokes writes on the staff and catalogue tables);
   - impersonation is deliberately absent (ADR-015 §4).

   The in-product recovery path is therefore **recovery codes plus a password reset**, and
   nothing else. A password reset does **not** clear the second factor: `resetPassword` changes
   the hash and revokes sessions, and MFA stays on by design (that is what makes a stolen mailbox
   insufficient).

4. **Break-glass, operator only.** When a user has lost both the authenticator and every recovery
   code, the only route is an operator action with the migration role. It is out of band by
   necessity: it is not recorded in `audit_events` automatically, so it must be recorded manually
   (§0.3) and it needs a ticket and a second approver. Minimum preconditions: the request came
   through a verified channel, identity was re-established out of band, and the operator's own
   session is at `auth_level='mfa'`.

   ```sql
   begin;
   update user_security
      set mfa_enabled = false,
          mfa_confirmed_at = null,
          totp_secret_ciphertext = null,
          totp_secret_nonce = null,
          totp_secret_auth_tag = null,
          totp_secret_key_id = null,
          updated_at = now()
    where user_id = '<user-uuid>';

   update mfa_recovery_codes set consumed_at = now()
    where user_id = '<user-uuid>' and consumed_at is null;

   update auth_sessions set revoked_at = now(), revoked_reason = 'mfa_reset_operator'
    where user_id = '<user-uuid>' and revoked_at is null;

   insert into audit_events
     (actor_type, actor_id, action, target_type, target_id, outcome, metadata)
   values
     ('platform_staff', '<operator-uuid>', 'ops.break_glass.mfa_reset', 'account',
      '<user-uuid>', 'success',
      jsonb_build_object('reason', 'lost_factor_and_recovery_codes', 'ticket', '<ticket-ref>',
                         'approvedBy', '<approver-uuid>'));
   commit;
   ```

   All six columns are cleared in one statement because the constraint
   `user_security_mfa_material_consistent` refuses a half-cleared row.

5. Tell the user to enrol again from a fresh session (`POST /api/v1/auth/mfa/enrollment`, then
   `…/enrollment/confirm`) and to store the new recovery codes.

---

## 8. Respond to a suspected credential-stuffing campaign

### 8.1 The buckets and their knobs

`apps/api/src/auth/rate-limit.service.ts` writes fixed windows with one Lua `INCR`+`PEXPIRE`
script. Two policies exist, both configured per environment:

| Bucket    | Key shape (logical)                                                   | Knobs                                                                            | Defaults     |
| --------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------ |
| Login     | `saas:rl:login:<sha256(email)>:<ip>:<window-start>`                   | `AUTH_LOGIN_RATE_LIMIT_ATTEMPTS`, `AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS`         | 10 per 300 s |
| Sensitive | `saas:rl:sensitive:<operation>:<sha256(subject)>:<ip>:<window-start>` | `AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS`, `AUTH_SENSITIVE_RATE_LIMIT_WINDOW_SECONDS` | 5 per 900 s  |

The `sensitive` bucket covers these operation names, all of which appear in the key:
`registration`, `email-verification`, `password-forgot`, `password-reset` (subject is the
SHA-256 of the reset token), `password-change`, `mfa-enrollment`, `mfa-verify`, `mfa-disable`,
`mfa-recovery-codes`.

The physical key additionally carries `REDIS_KEY_PREFIX` (ioredis applies `keyPrefix` to `eval`
keys too), so with the default prefix the stored shape is
`saas:saas:rl:login:<sha256-email>:<ip>:<window-start>`. No email address or plaintext subject
ever appears in a key.

### 8.2 Detect

```bash
# Windows
docker exec -e REDISCLI_AUTH="$env:SAAS_REDIS_PASSWORD" saas-redis \
  redis-cli --scan --pattern 'saas:saas:rl:login:*'

# POSIX
docker exec -e REDISCLI_AUTH="$SAAS_REDIS_PASSWORD" saas-redis \
  redis-cli --scan --pattern 'saas:saas:rl:login:*'
```

Redis holds no durable business data (no persistence: `appendonly no`, `save ''` in
`compose.yaml`), so treat these keys as live evidence and pull them before anything restarts.

Authoritative evidence is the audit record, not Redis:

```sql
select metadata->>'reason' as reason, count(*) as events
  from audit_events
 where action = 'auth.login' and outcome = 'denied'
   and occurred_at > now() - interval '1 hour'
 group by 1 order by 2 desc;
```

`invalid_credentials` at volume is the stuffing signature; `no_local_credential` means the
address exists but has no password; `rate_limited` and `rate_limit_unavailable` are the two
limiter refusals and are recorded with the same action name by `enforceRateLimit`
(`apps/api/src/auth/auth.service.ts`).

### 8.3 Act

1. Tighten, then redeploy. These are configuration, not hot-reloadable:
   `AUTH_LOGIN_RATE_LIMIT_ATTEMPTS` (min 3), `AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS` (min 30),
   `AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS` (min 2), `AUTH_SENSITIVE_RATE_LIMIT_WINDOW_SECONDS`
   (min 60).
2. Suspend the accounts that were successfully compromised, not the ones that were merely
   attacked (§3). A failed attempt is not a compromise.
3. Revoke sessions for any account that authenticated successfully from an unexpected address
   (§2). Note that `auth_sessions` has no IP column — you cannot answer "which sessions came
   from this address" from the database. Correlate through the request log by `requestId`
   instead.
4. Do not delete or edit audit rows. They are the incident record and they are immutable by
   trigger.
5. Watch `select count(*) from audit_events where action='auth.register' and occurred_at > now() - interval '1 hour';`
   for a matching registration wave; the registration bucket is `sensitive`, keyed by email and
   IP.

### 8.4 What the limiter does and does not do

- A fixed window admits up to twice the cap across a boundary. It bounds an attack; it is not a
  guarantee (threat model §4.6).
- Keying on the `(email, IP)` pair means an attacker from many addresses spreads the budget, and
  a stranger cannot lock a known account out by hammering it from one address.
- Success clears the login bucket; probe failures hold it.

---

## 9. Rotate the database runtime credential

1. Rotate the password at the database. The runtime role can change its own credential, so this
   needs no superuser:

   ```bash
   psql "$DATABASE_URL" -c "alter role <runtime-role> login password '<new-password>'"
   ```

   Or, with the bootstrap superuser (mirrors what
   `infra/docker/postgres/init/01-init-roles.sh` does on first volume creation):

   ```bash
   docker exec -it saas-postgres psql -U postgres -d saas \
     -c "alter role <runtime-role> login password '<new-password>'"
   ```

   The role names come from `SAAS_APP_ROLE` / `SAAS_MIGRATOR_ROLE`
   (`infra/docker/postgres/init/01-init-roles.sh`); the local example values are `saas_app` and
   `saas_migrator`.

2. Update the secret store and `DATABASE_URL`, then restart the API. Existing pooled connections
   keep working until they are replaced, so an old credential is not revoked by the change —
   revoke it deliberately if that is the requirement: rotate, restart everything, then confirm no
   session is still authenticated as the old password (`select usename, count(*) from
pg_stat_activity where usename = '<runtime-role>' group by 1;`).

3. Do not touch `MIGRATION_DATABASE_URL`'s role privileges while doing this. It must stay
   `NOSUPERUSER`, `NOBYPASSRLS` and the schema owner; the runtime role must stay non-owner,
   `NOBYPASSRLS`, without `CREATE`.

4. Verify the isolation floor still holds after any credential work (from the runtime role):

   ```sql
   select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user;
   select count(*) from pg_tables where schemaname = 'public' and tableowner = current_user;
   -- expected: (<runtime-role>, false, false) and 0
   ```

---

## 10. Rotate the session and CSRF cookie names

`AUTH_SESSION_COOKIE_NAME` (default `saas_session`) and `AUTH_CSRF_COOKIE_NAME` (default
`saas_csrf`) are read at startup and validated against `^[A-Za-z][A-Za-z0-9_-]{2,63}$`.

Effect on existing sessions — read before scheduling:

- Cookies are read **by configured name** (`readSessionSecret` / `readCsrfSecret` in
  `apps/api/src/auth/cookies.ts`). After the rename, every browser presents a cookie the API no
  longer looks for: the session is unreachable even though the `auth_sessions` row is still valid.
- The user-visible result is `UNAUTHENTICATED` (401) — treated as "never signed in" — not
  `SESSION_EXPIRED`. See the accepted item in `phase-4-known-issues.md`.
- A rename is therefore **not** a credential rotation: it is a forced sign-out for everyone,
  with the session rows left live until they idle out or are revoked. If the intent is to kill
  sessions, revoke them (§2) rather than renaming a cookie.
- Symptom of an unnecessary rename: all traffic shows a wave of 401 `UNAUTHENTICATED` while
  `auth_sessions` still lists live rows with recent `last_seen_at` values that then stop moving.

Because both cookies are set and cleared together in `auth.controller.ts` (`issueCookies`,
`clearCookies`), renaming one without the other leaves the client with a CSRF cookie it cannot
use, and every state-changing request fails as `FORBIDDEN` with `details[0].message` of
`missing_cookie` or `session_mismatch`. Rename both or neither.

---

## 11. When the mail provider is down

`MailService` (`apps/api/src/mail/mail.service.ts`) returns an explicit outcome and never claims
a delivery that did not happen:

| Outcome       | Reason            | Meaning                                                                                                    |
| ------------- | ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `delivered`   | —                 | accepted by the sink or the SMTP server                                                                    |
| `unavailable` | `disabled`        | `MAIL_DRIVER=disabled`: no attempt was made                                                                |
| `unavailable` | `not_configured`  | SMTP driver without `MAIL_FROM_ADDRESS`/`MAIL_SMTP_HOST`, or capture mode in a production-like environment |
| `failed`      | `rejected`        | per-recipient rejection or a 5xx SMTP response                                                             |
| `failed`      | `timeout`         | nothing within the 10 s deadline                                                                           |
| `failed`      | `transport_error` | anything else                                                                                              |

What the caller does with a non-`delivered` outcome
(`apps/api/src/auth/auth.service.ts`): writes an audit event with
`metadata.reason = <status>_<reason>`, then throws `mailUnavailable()` — a 503.

Operational consequences:

1. `POST /auth/register`, `POST /auth/email/verification/request` and
   `POST /auth/password/forgot` return 503. The **token row is already committed**, so a resend
   after recovery supersedes the undelivered one. There is no queue and no retry in the code:
   nothing will be delivered later by itself.
2. **On the wire the 503 carries `code: "SERVICE_UNAVAILABLE"`, not `MAIL_UNAVAILABLE`.** The
   intent is `MAIL_UNAVAILABLE` (`auth-errors.ts`), but
   `apps/api/src/common/filters/exception-mapper.ts` replaces the `code` of every status ≥ 500
   with `codeForStatus(status)`. Distinguish the cause by the audit row, not by the response
   code. This is registered in `phase-4-known-issues.md` and is not something an operator can
   work around.
3. Diagnose: `select action, metadata->>'reason' as reason, count(*) from audit_events where
outcome = 'failure' and occurred_at > now() - interval '15 minutes' group by 1,2 order by 3 desc;`
   The mail service also logs one line per message with `mailId`, `outcome`, `reason` and
   `providerMessageId` — never the recipient.
4. `MAIL_DRIVER=disabled` in staging or production is refused by configuration validation at
   boot, so "mail is silently off in production" is not a reachable state; either the process
   runs with `smtp`, or it does not start.
5. Never "fix" this by pointing production at `capture`. The config validator refuses it, and
   `deliverToCaptureSink` independently reports `unavailable/not_configured` for a
   production-like environment.

---

## 12. When Redis is down

Redis is on the authentication request path twice, and both paths fail closed.

**Rate limiting** (`apps/api/src/auth/rate-limit.service.ts`):

- `query()` refuses without asking the store when `store.status !== 'ready'`, and maps any throw
  or 1 s timeout to `'unavailable'`.
- `consume()` turns that into `{allowed: false, basis: 'store_unavailable'}`, and
  `AuthService.enforceRateLimit` throws `rateLimited(retryAfterSeconds)` — 429 with
  `details[0] = {path:"retry_after_seconds", message:"<n>"}` — and writes the audit event with
  reason `rate_limit_unavailable` (distinguishable from `rate_limited`).
- The warning log carries `operation`, `basis` and `storeStatus` only, never the key.

Expected impact:

| Surface                                                                                                   | With Redis down                                           |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `register`, `login`, `email/verification/request`, `password/forgot`, `password/reset`, `password/change` | 429 — the limiter refuses                                 |
| `mfa/enrollment`, `mfa/enrollment/confirm`                                                                | 503 (cache unavailable; `dependencyUnavailable('cache')`) |
| `mfa/verify`, `mfa/disable`, `mfa/recovery-codes/regenerate`                                              | 429 (rate limiter) — they cannot reach the handler at all |
| `GET /auth/me`, `GET /auth/sessions`, `POST /auth/logout`                                                 | work: session validation and revocation are database-only |
| `GET /health/live`, `/health/ready`                                                                       | report the dependency state                               |

```bash
pnpm infra:status
docker exec -e REDISCLI_AUTH="$SAAS_REDIS_PASSWORD" saas-redis redis-cli ping
```

Recovering Redis does not have to be a deploy: the rate-limit store reads `client.status` on
every call, and the cache client has a `ready()` signal. A restart of Redis is acceptable —
it holds no durable data and losing it loses only in-flight windows and unconfirmed MFA
enrolments. Do not "restore" it by raising `AUTH_*_RATE_LIMIT_*` to a large value: the fail-closed
behaviour is the control, and the affinity to Redis is documented as an accepted trade
(ADR-011 §6, threat model §4.2).

---

## 13. Interpret an authorization denial storm

Denials raised by `AuthorizationService` write one audit action:

```sql
select metadata->>'reason'        as reason,
       metadata->>'permission'    as permission,
       metadata->>'permissionScope' as scope,
       count(*)                   as events
  from audit_events
 where action = 'authorization.permission_denied'
   and occurred_at > now() - interval '30 minutes'
 group by 1, 2, 3
 order by events desc;
```

Read the `reason` column, not the volume:

| Reason                       | What it means                                                                                                                                             | First check                                                                                                    |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `missing_permission`         | The context is faithful but the role does not grant the key. Expected for a denied write; a storm means a client is looping on an action it may not take. | Is some UI retrying? Is a role missing a grant it should have?                                                 |
| `unknown_permission`         | The code asked about a key the catalogue does not contain. Roles and URLs cannot produce this — it is a code/catalogue drift.                             | Deploy of a build whose `apps/api/src/authorization/permissions.ts` is newer than the applied `0003` seed.     |
| `catalogue_unavailable`      | A context's permission set did not reconcile with its own role (`isContextFaithful`).                                                                     | A context built from something other than the catalogue loader — usually a test double or a hand-written stub. |
| `scope_mismatch`             | A `platform.*` key was evaluated against a tenant context, or a `tenant.*` key against a platform context.                                                | A route wired with the wrong decorator, or a shared helper used across the two namespaces.                     |
| `workspace_context_required` | A workspace permission was checked from a tenant context.                                                                                                 | A route missing `@TenantScoped()` + a workspace selector, or missing `tenant.workspaces.admin_all`.            |
| `tenant_not_active`          | The tenant is suspended or closed.                                                                                                                        | §4.                                                                                                            |

Two things the audit table will **not** show you, because the guards raise them before any
context exists and write no audit row:
`MembershipRequiredError` (403 `MEMBERSHIP_REQUIRED` — forged or absent tenant selector,
ambiguous membership) and `WorkspaceAccessDeniedError` (403 `FORBIDDEN` — missing/suspended
workspace membership). Those appear only in the request log and in HTTP metrics. If the expected
denial volume is 403s but the audit query returns almost nothing, look at the access log for
`MEMBERSHIP_REQUIRED` before concluding the authorization layer is silent.

Also: a denial storm on a route that returns 503 instead of 403 is not a permission problem. A
503 from this layer means the catalogue or the membership store could not be read, and in that
case nothing was denied — it was refused as unavailable.

---

## 14. Verify audit integrity after an incident

Run in this order. Steps 1–3 are read-only; step 4 deliberately attempts a write.

1. **The table is still append-only.** Try each of these as the runtime role — they must all
   fail, not succeed:

   ```sql
   update audit_events set outcome = 'success' where id = '<any-id>';
   delete from audit_events where id = '<any-id>';
   truncate audit_events;
   ```

   Since migration `0006` the runtime role holds no `UPDATE` or `DELETE` on `audit_events` at
   all, so the first two fail as "permission denied" for the statement (SQLSTATE `42501`) before
   any policy is consulted. That is the intended layering: privilege, then policy, then trigger.
   If any of the three **succeeds**, the grants, the policies and the triggers have all been
   dropped and the incident is a schema compromise, not an application bug — check step 2 and the
   ledger before concluding anything else. A `42501` from `truncate` is the only one that still
   comes from the trigger, because `TRUNCATE` is not covered by a table grant.

2. **The triggers and policies are still the ones migration 0004 installed.**

   ```sql
   select tgname from pg_trigger
    where tgrelid = 'audit_events'::regclass and not tgisinternal;
   -- expected: audit_events_no_update_or_delete, audit_events_no_truncate

   select policyname, cmd from pg_policies where tablename = 'audit_events' order by 1;
   -- expected: audit_events_select (SELECT), audit_events_insert (INSERT),
   --           audit_events_select_platform_staff (SELECT, added by 0005)

   select relname, relrowsecurity, relforcerowsecurity
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity;
   -- expected: 7 rows, all relforcerowsecurity = true
   ```

3. **The schema matches the ledger.** `pnpm db:status`. A missing row, a checksum mismatch or an
   unrecorded file means someone with the migration role changed the schema; the ledger is the
   only place that shows it.

4. **Look for the gap, not for the absence.** An attacker who could not delete rows may instead
   have acted in a window that produced no event.

   ```sql
   -- hourly volume, to spot an unexplained hole
   select date_trunc('hour', occurred_at) as hour, outcome, count(*)
     from audit_events
    where occurred_at > now() - interval '48 hours'
    group by 1, 2 order by 1 desc;

   -- everything for one actor, ordered, which is what an incident timeline needs
   select occurred_at, action, outcome, tenant_id, target_type, target_id, request_id,
          metadata->>'reason' as reason
     from audit_events
    where actor_id = '<user-uuid>'
    order by occurred_at;

   -- events with no actor: platform actions, and refused logins for unknown addresses
   select occurred_at, action, outcome, request_id, metadata->>'reason' as reason
     from audit_events
    where actor_id is null and occurred_at > now() - interval '24 hours'
    order by occurred_at desc;
   ```

   Remember the visibility rule while reading: a tenant-owned row is only visible when it is in
   the current tenant context, a tenant-less row only to its own actor, and tenant-less rows
   additionally to active platform staff (`0005`). A query without context returning few rows is
   the policy working, not the record being empty. Use the context pattern from §0.2 when you
   need a specific tenant's history.

5. **Check the correlation chain.** `audit_events.request_id` has a shape constraint, so it is
   either a well-formed token or `null`. Take a `request_id` from the incident and follow it into
   the request log; the same id is what the client saw in `error.requestId` and in the
   `x-request-id` header.

6. **Reconcile with the domain tables.** The audit row commits in the same transaction as the
   change it describes (`AuditService.record`), so the two must agree. A revocation with no audit
   row, or an audit row for a session that never existed, is a finding.

   ```sql
   select s.id, s.revoked_at, s.revoked_reason
     from auth_sessions s
    where s.user_id = '<user-uuid>' and s.revoked_at is not null
    order by s.revoked_at;
   ```

7. **Preserve before you repair.** `pnpm db:backup`. The record cannot be edited and a
   correcting event is the only correct repair — write one that says what was wrong.

---

## 15. Security-relevant environment variables

All read and validated in `apps/api/src/config/parse-env.ts`; a value that violates its rule
stops the process at startup (`ConfigurationError`) rather than degrading at runtime.

| Variable                                   | Default                                                               | Failure behaviour when unset                                                                                                     | Why it is security-relevant                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `AUTH_MFA_ENCRYPTION_KEY`                  | — (**required**)                                                      | Boot fails: "is required but was not provided". No default exists by design.                                                     | AES-256 key for TOTP seeds; must be 64 lowercase hex characters (32 bytes).                      |
| `AUTH_MFA_ENCRYPTION_KEY_ID`               | `v1`                                                                  | Defaults to `v1`. If the seeded rows were sealed under a different id, every seed becomes unreadable (see §6).                   | Bound as AES-GCM associated data; `open()` refuses a mismatched id.                              |
| `AUTH_SESSION_COOKIE_NAME`                 | `saas_session`                                                        | Defaults. A rename invalidates every live cookie (§10).                                                                          | Names the `HttpOnly` credential cookie.                                                          |
| `AUTH_CSRF_COOKIE_NAME`                    | `saas_csrf`                                                           | Defaults.                                                                                                                        | Names the readable double-submit cookie; must be renamed together with the session cookie.       |
| `AUTH_SESSION_COOKIE_SECURE`               | `true` in staging/production, else `false`                            | Follows the environment.                                                                                                         | `Secure` is what keeps the session cookie off plain HTTP.                                        |
| `AUTH_SESSION_IDLE_TIMEOUT_MINUTES`        | `60` (5–1440)                                                         | Defaults.                                                                                                                        | Bounds an abandoned session; also the value a pre-MFA challenge can only shorten.                |
| `AUTH_SESSION_ABSOLUTE_TIMEOUT_HOURS`      | `720` (1–8760)                                                        | Defaults.                                                                                                                        | Hard cap on session life; also the cookie `Max-Age`.                                             |
| `AUTH_TOTP_ISSUER`                         | `SERVICE_NAME`                                                        | Falls back to the service name.                                                                                                  | Shown in the authenticator; a wrong value makes codes hard to distinguish, not invalid.          |
| `AUTH_EMAIL_LINK_BASE_URL`                 | first `WEB_ALLOWED_ORIGINS` entry; **required** in staging/production | Falls back to the first allowed origin, which is localhost in dev/test.                                                          | Prefix of every verification and reset link — a wrong host sends live tokens to the wrong place. |
| `AUTH_LOGIN_RATE_LIMIT_ATTEMPTS`           | `10` (3–100)                                                          | Defaults.                                                                                                                        | Login bucket cap.                                                                                |
| `AUTH_LOGIN_RATE_LIMIT_WINDOW_SECONDS`     | `300` (30–3600)                                                       | Defaults.                                                                                                                        | Login bucket window.                                                                             |
| `AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS`       | `5` (2–50)                                                            | Defaults.                                                                                                                        | Cap for password, MFA, verification and registration operations.                                 |
| `AUTH_SENSITIVE_RATE_LIMIT_WINDOW_SECONDS` | `900` (60–86400)                                                      | Defaults.                                                                                                                        | Window for the same.                                                                             |
| `MAIL_DRIVER`                              | `disabled`                                                            | Stays `disabled`: every mail send reports `unavailable/disabled` and the API answers 503. Refused at boot in staging/production. | Determines whether verification and reset mail can leave the process at all.                     |
| `MAIL_FROM_ADDRESS`                        | — (**required** when `smtp` or in staging/production)                 | Boot fails when required.                                                                                                        | Envelope sender.                                                                                 |
| `MAIL_SMTP_HOST`                           | — (**required** when `smtp`)                                          | Boot fails when required; when the driver is not `smtp` the send path reports `unavailable/not_configured`.                      | The only delivery transport.                                                                     |
| `MAIL_SMTP_PORT` / `MAIL_SMTP_SECURE`      | `587` / `false`                                                       | Defaults.                                                                                                                        | 587 without `Secure` means STARTTLS is required by the server, not by this client.               |
| `MAIL_SMTP_USER` / `MAIL_SMTP_PASSWORD`    | —                                                                     | Both unset means an unauthenticated relay; setting only the user is a boot failure.                                              | SMTP credentials; never logged.                                                                  |
| `MAIL_CAPTURE_DIR`                         | `./artifacts/mail`                                                    | Defaults.                                                                                                                        | Capture sink location; messages contain live tokens and are written `0o600`.                     |
| `WEB_ALLOWED_ORIGINS`                      | two localhost origins; **required** in staging/production             | Boot fails in staging/production; localhost allowlist in dev/test.                                                               | The CSRF origin allowlist. A wildcard is refused in production and never authorises a mutation.  |
| `TRUST_PROXY`                              | `false`                                                               | Express does not trust `X-Forwarded-For`.                                                                                        | Decides whether `request.ip` — the rate-limit bucket key — is client-supplied.                   |
| `REDIS_KEY_PREFIX`                         | — (**required**)                                                      | Boot fails.                                                                                                                      | Namespace for rate-limit windows and pending MFA seeds.                                          |
| `DATABASE_URL`                             | — (**required**)                                                      | Boot fails.                                                                                                                      | The runtime connection; must use the non-owner, `NOBYPASSRLS`, no-`CREATE` role.                 |
| `MIGRATION_DATABASE_URL`                   | — (**required** for the CLI, not the API)                             | `pnpm db:migrate` / `db:status` fail.                                                                                            | The only role allowed to change schema, seed the catalogue or grant platform staff.              |
| `ENABLE_API_DOCS`                          | `true` in development/test, `false` in staging/production             | Follows the environment.                                                                                                         | Must be false outside development/test (validated).                                              |

---

## 16. Quick reference

| Situation                        | First command                                         |
| -------------------------------- | ----------------------------------------------------- |
| One session is suspect           | §1                                                    |
| An account is compromised        | §3, then §2                                           |
| A whole customer must be cut off | §4                                                    |
| Credential-stuffing wave         | §8                                                    |
| Lost authenticator               | §7                                                    |
| Redis unreachable                | §12                                                   |
| Mail outage                      | §11                                                   |
| Denials everywhere               | §13                                                   |
| After any incident               | §0.3 and §14                                          |
| Infrastructure health            | `pnpm infra:status`, `docker compose logs --tail=200` |
| Migration ledger                 | `pnpm db:status`                                      |

## Abuse budgets that an operator may need to tune

| Variable                                                 | Default     | What it bounds                                                                                 |
| -------------------------------------------------------- | ----------- | ---------------------------------------------------------------------------------------------- |
| `AUTH_LOGIN_RATE_LIMIT_ATTEMPTS` / `_WINDOW_SECONDS`     | 10 / 300 s  | failed logins per email and client IP                                                          |
| `AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS` / `_WINDOW_SECONDS` | 5 / 900 s   | registration, verification, password reset and change, MFA enrolment and verification, step-up |
| `INVITATION_RATE_LIMIT_ATTEMPTS` / `_WINDOW_SECONDS`     | 30 / 3600 s | invitation mail per administrator, per tenant                                                  |

All three fail **closed**: when Redis cannot answer, the attempt is refused. Raising a limit to
unblock a legitimate bulk onboarding is a deliberate, reviewable change; disabling the store
is not, because an unavailable limiter would make the API an open mail relay.

## Secrets that production refuses to start with

Configuration parsing refuses any production-like start whose secrets match the placeholders
published in `.env.example` (`saas_app_local_dev_pw`, `saas_migrator_local_dev_pw`,
`saas_redis_local_dev_pw`, `saas_local_secret_dev_only`, and the 64-character `a` MFA key), and
refuses an MFA encryption key that is a single repeated character. If a deployment fails to
start with `AUTH_MFA_ENCRYPTION_KEY uses the local MFA encryption key that is published in
.env.example`, generate a key (`openssl rand -hex 32`) instead of lowering the check.
