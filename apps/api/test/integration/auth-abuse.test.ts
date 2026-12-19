import { randomUUID } from 'node:crypto';
import { verify as verifyArgon2 } from '@node-rs/argon2';
import { generateSync } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RateLimitService } from '../../src/auth/rate-limit.service';
import { generateSecret, hashSecret } from '../../src/auth/secret';
import { MembershipRequiredError } from '../../src/authorization/authorization.errors';
import { AuthorizationService } from '../../src/authorization/authorization.service';
import { CacheService } from '../../src/cache/cache.service';
import { DatabaseService } from '../../src/database/database.service';
import { SCOPE_SETTING_KEYS, withTransaction } from '../../src/database/transaction';
import {
  TEST_PASSWORD,
  createAuthHarness,
  currentUserId,
  errorCode,
  errorMessage,
  objectField,
  setCookies,
  stringField,
  type AuthClient,
  type AuthHarness,
} from '../helpers/auth-harness';
import { assertNoSecretsInText } from '../helpers/test-app';

/**
 * Phase 4 — authentication abuse: REG-004…015, LOG-020…035, VER-056…060, PWD-069…075.
 *
 * The flows themselves are proved in `auth.test.ts` and `auth-mfa.test.ts`. What this file
 * adds is the *evidence* those tests deliberately do not gather: what the database row
 * actually contains, what the real Redis buckets do under load and across two app
 * instances, what happens when a dependency is unavailable or a statement fails half-way
 * through a transaction, and what the process wrote to its log.
 *
 * Three harnesses, all built by `createAuthHarness` (the real bootstrap, the real
 * PostgreSQL pool, the real Redis client) and therefore three independent applications
 * sharing one database and one Redis:
 *
 *  - `harness` runs almost everything;
 *  - `peer` exists so "distributed" claims are shown between two processes rather than by
 *    reusing one in-process object (REG-013, LOG-025, VER-060);
 *  - `degraded` has its Redis connection closed inside one test, which is how the
 *    fail-closed behaviour of the rate limiter is observed (LOG-029).
 *
 * Two techniques are worth explaining because they are the only way to reach the states
 * under test honestly:
 *
 *  - **A dependent statement is made to fail** (REG-014, LOG-030) by holding a `SHARE`
 *    table lock on a second connection — `SHARE` conflicts with the `ROW EXCLUSIVE` lock an
 *    `INSERT` takes — and then cancelling the blocked backend with `pg_cancel_backend`. The
 *    request fails *inside* its transaction, after earlier statements have already run, so
 *    the rollback is the thing being asserted. Cancelling (rather than terminating) keeps
 *    the pooled connection healthy, so the rest of the suite is unaffected.
 *  - **Rate-limit state is read back from the store** (LOG-022) through
 *    `RateLimitService.peek`/`reset`, which address exactly the key the endpoint used.
 *    Nothing is stubbed: the counter the test inspects is the counter Redis holds.
 */

let harness: AuthHarness;
let peer: AuthHarness;
let degraded: AuthHarness;

beforeAll(async () => {
  harness = await createAuthHarness();
  peer = await createAuthHarness();
  degraded = await createAuthHarness();
}, 180_000);

afterAll(async () => {
  await degraded.close();
  await peer.close();
  await harness.close();
});

// ── helpers ──────────────────────────────────────────────────────────────────────

/** Registers an account and consumes its verification link. */
async function registerVerified(client: AuthClient, label: string): Promise<string> {
  const email = harness.email(label);
  const registered = await client.post('/register', { email, password: TEST_PASSWORD });
  expect(registered.status).toBe(202);
  const confirmed = await client.post('/email/verification/confirm', {
    token: harness.capturedToken(email),
  });
  expect(confirmed.status).toBe(200);
  return email;
}

/** Signs in and asserts the fully authenticated outcome. */
async function signIn(client: AuthClient, email: string, password = TEST_PASSWORD): Promise<void> {
  const response = await client.post('/login', { email, password });
  expect(response.status).toBe(200);
  expect(stringField(response.body, 'status')).toBe('authenticated');
}

/** The caller's id, read from `/auth/me` after signing in. */
async function currentUserIdAfterLogin(client: AuthClient, email: string): Promise<string> {
  await signIn(client, email);
  return await currentUserId(client);
}

/**
 * The comparable shape of an error envelope, with the per-request correlation id neutralised.
 *
 * Two refusals can only be called "the same answer" if the one field that is *supposed* to
 * differ between requests is excluded from the comparison.
 */
function envelopeShape(body: Record<string, unknown>): string {
  const error = objectField(body, 'error') ?? {};
  return JSON.stringify({ ...error, requestId: 'ignored' });
}

/** How many messages for `recipient` carry the password-reset link, newest first. */
function resetLinkMails(recipient: string): string[] {
  return harness
    .capturedMessages(recipient)
    .filter((message) => message.includes('/reset-password'));
}

/** The `error.details` array of an error envelope. */
function detailsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const error = body['error'];
  if (typeof error !== 'object' || error === null) {
    return [];
  }
  const details = (error as Record<string, unknown>)['details'];
  return Array.isArray(details) ? (details as Array<Record<string, unknown>>) : [];
}

/** The `retry_after_seconds` detail a rate-limit refusal carries. */
function retryAfterSeconds(body: Record<string, unknown>): number {
  const entry = detailsOf(body).find((detail) => detail['path'] === 'retry_after_seconds');
  return Number(entry?.['message'] ?? Number.NaN);
}

/** The `reason` detail of a refusal whose cause is machine-readable. */
function refusalReason(body: Record<string, unknown>): string | undefined {
  const entry = detailsOf(body)[0];
  return typeof entry?.['message'] === 'string' ? entry['message'] : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** The pool the application itself uses. */
function database(): DatabaseService {
  return harness.app.get(DatabaseService);
}

/** The two tables whose dependent inserts these tests deliberately fail. */
type LockableTable = 'auth_sessions' | 'email_verification_tokens';

/**
 * Holds a `SHARE` lock on `table` while `work` runs.
 *
 * `SHARE` conflicts with the `ROW EXCLUSIVE` lock an `INSERT` takes, so an insert into this
 * table from any other connection waits. It needs only UPDATE privilege, which the runtime
 * role holds on both tables, so no ownership or superuser right is assumed.
 */
async function withTableLocked<T>(table: LockableTable, work: () => Promise<T>): Promise<T> {
  const holder = await database().connect();
  try {
    await holder.query('begin');
    await holder.query(`lock table ${table} in share mode`);
    return await work();
  } finally {
    try {
      await holder.query('rollback');
    } catch {
      // A failed rollback only means the lock is already gone with the connection.
    }
    holder.release();
  }
}

/**
 * Cancels the backend that is waiting on a lock, so the statement it is running fails.
 *
 * Returns false when no backend was waiting, which the caller asserts on: a silently
 * "successful" test that never actually blocked anything would prove nothing.
 */
async function cancelBlockedInsert(table: LockableTable): Promise<boolean> {
  const probe = await database().connect();
  try {
    for (let attempt = 0; attempt < 250; attempt += 1) {
      const waiting = await probe.query<{ pid: number }>(
        `select pid from pg_locks where not granted and relation = $1::regclass`,
        [table],
      );
      const pid = waiting.rows[0]?.pid;
      if (pid !== undefined) {
        const cancelled = await probe.query<{ cancelled: boolean }>(
          'select pg_cancel_backend($1) as cancelled',
          [pid],
        );
        return cancelled.rows[0]?.cancelled === true;
      }
      await delay(20);
    }
    return false;
  } finally {
    probe.release();
  }
}

// ── registration ────────────────────────────────────────────────────────────────

describe('registration', () => {
  it('REG-004 registering a normalised duplicate creates no second user and leaks nothing', async () => {
    const client = harness.client();
    const email = harness.email('reg004');

    const first = await client.post('/register', { email, password: TEST_PASSWORD });
    expect(first.status).toBe(202);
    // Same mailbox, written the way a stranger would guess it: upper case and padded.
    const second = await client.post('/register', {
      email: `  ${email.toUpperCase()}  `,
      password: 'another long passphrase',
    });

    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    const rows = await harness.sql<{ id: string }>(
      'select id from users where email_normalized = $1',
      [email],
    );
    expect(rows).toHaveLength(1);
    // One link, not two: a stranger cannot make the API mail the address again.
    expect(harness.capturedMessages(email)).toHaveLength(1);
    // The answer says nothing about the address already existing.
    const serialised = JSON.stringify(second.body);
    expect(serialised).not.toContain(email);
    expect(serialised.toLowerCase()).not.toContain('already');
    expect(serialised.toLowerCase()).not.toContain('exists');
  });

  it('REG-005 any casing or surrounding whitespace resolves to the one stored identity', async () => {
    const client = harness.client();
    const email = harness.email('reg005');

    const registered = await client.post('/register', {
      email: `  ${email.replace('reg005', 'ReG005')}  `,
      password: TEST_PASSWORD,
    });
    expect(registered.status).toBe(202);

    const [row] = await harness.sql<{ email_normalized: string; email_display: string }>(
      'select email_normalized, email_display from users where email_normalized = $1',
      [email],
    );
    // The identity key and the stored display form are both the normalised address, so a
    // later lookup can never miss a row because of case or padding.
    expect(row?.email_normalized).toBe(email);
    expect(row?.email_display).toBe(email);
    expect(row?.email_display).not.toMatch(/\s/u);

    // The link works, and a sign-in typed in yet another casing resolves to the same row.
    expect(
      (await client.post('/email/verification/confirm', { token: harness.capturedToken(email) }))
        .status,
    ).toBe(200);
    expect(
      (await client.post('/login', { email: email.toUpperCase(), password: TEST_PASSWORD })).status,
    ).toBe(200);
  });

  it('REG-006 a malformed address is refused by the contract and creates nothing', async () => {
    const client = harness.client();
    const candidates = [
      'no-at-sign',
      'two@@example.test',
      'user@example',
      'a b@example.test',
      '',
      `${'a'.repeat(250)}@example.test`,
    ];

    for (const candidate of candidates) {
      const response = await client.post('/register', {
        email: candidate,
        password: TEST_PASSWORD,
      });
      expect(response.status).toBe(400);
      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
      expect(setCookies(response)).toEqual([]);
    }

    // Nothing reached the table: no row for any of the shapes above.
    const rows = await harness.sql<{ id: string }>(
      `select id from users where email_display = any($1::text[])`,
      [candidates.filter((candidate) => candidate !== '')],
    );
    expect(rows).toEqual([]);
  });

  it('REG-007 a password outside the documented length is refused and creates nothing', async () => {
    const client = harness.client();
    const email = harness.email('reg007');
    const refused = ['', 'short', 'elevenchars', 'a'.repeat(300)];

    for (const password of refused) {
      const response = await client.post('/register', { email, password });
      expect(response.status).toBe(400);
      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    }
    // The boundary itself is accepted, so the rule is a minimum and not an accident.
    expect((await client.post('/register', { email, password: 'twelve chars' })).status).toBe(202);
    // Only the accepted attempt created a row, and it stored the accepted password's hash.
    expect(
      await harness.sql('select id from users where email_normalized = $1', [email]),
    ).toHaveLength(1);
  });

  it('REG-008 the stored credential is a PHC argon2id string with the documented parameters', async () => {
    const client = harness.client();
    const email = harness.email('reg008');
    expect((await client.post('/register', { email, password: TEST_PASSWORD })).status).toBe(202);

    const [row] = await harness.sql<{ password_hash: string; password_algorithm: string }>(
      'select password_hash, password_algorithm from users where email_normalized = $1',
      [email],
    );
    const stored = row?.password_hash ?? '';
    expect(stored).not.toBe('');
    expect(row?.password_algorithm).toBe('argon2id');

    // The PHC string is read out of the row and its own header is parsed, so this asserts
    // what the database holds rather than repeating a constant from the service.
    expect(stored).toMatch(
      /^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/u,
    );
    const parameters = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/u.exec(stored);
    // OWASP baseline: 19 MiB of memory, two passes, one lane.
    expect(parameters?.slice(1).map(Number)).toEqual([19_456, 2, 1]);

    // And it really is a hash of the password the client chose — and of nothing else.
    expect(await verifyArgon2(stored, TEST_PASSWORD)).toBe(true);
    expect(await verifyArgon2(stored, `${TEST_PASSWORD} `)).toBe(false);
  });

  it('REG-009 no column of the identity tables holds the plaintext password', async () => {
    const client = harness.client();
    const email = harness.email('reg009');
    expect(
      (
        await client.post('/register', {
          email,
          password: TEST_PASSWORD,
          displayName: 'Reg Nine',
        })
      ).status,
    ).toBe(202);

    const columns = await harness.sql<{
      table_name: string;
      column_name: string;
      data_type: string;
    }>(
      `select table_name, column_name, data_type
         from information_schema.columns
        where table_schema not in ('pg_catalog', 'information_schema')
          and table_name in ('users', 'user_security')`,
    );
    const names = columns.map((column) => column.column_name);
    // Every column whose name suggests credential material, enumerated rather than trusted:
    // two password columns (the hash and the algorithm label) and the four fields that hold
    // a *sealed* TOTP seed. There is no `password`, `plain_password` or `raw_credential`
    // column — and no additional `*secret*` column this test does not know about.
    expect(names.filter((name) => /pass|secret/iu.test(name)).sort()).toEqual([
      'password_algorithm',
      'password_changed_at',
      'password_hash',
      'totp_secret_auth_tag',
      'totp_secret_ciphertext',
      'totp_secret_key_id',
      'totp_secret_nonce',
    ]);
    // The TOTP material is ciphertext, nonce and tag (bytea) plus the id of the key that
    // sealed it — so not one of those columns can hold a seed a reader could use.
    const seedColumns = columns.filter((column) => /totp_secret/iu.test(column.column_name));
    expect(seedColumns.map((column) => `${column.column_name}:${column.data_type}`).sort()).toEqual(
      [
        'totp_secret_auth_tag:bytea',
        'totp_secret_ciphertext:bytea',
        'totp_secret_key_id:text',
        'totp_secret_nonce:bytea',
      ],
    );

    // Every column of the row, rendered as one JSON document, is free of the plaintext.
    const [account] = await harness.sql<{ row: string }>(
      'select to_jsonb(u)::text as row from users u where u.email_normalized = $1',
      [email],
    );
    expect(account?.row ?? '').not.toContain(TEST_PASSWORD);
    expect(account?.row ?? '').toContain('argon2id');
    const [security] = await harness.sql<{ row: string }>(
      `select to_jsonb(s)::text as row from user_security s
        where s.user_id = (select id from users where email_normalized = $1)`,
      [email],
    );
    expect(security?.row ?? '').not.toContain(TEST_PASSWORD);
  });

  it('REG-010 privileged fields cannot be assigned through registration', async () => {
    const client = harness.client();
    const email = harness.email('reg010');

    // Every one of these bodies tries to hand the caller authority it does not have.
    const attempts: Array<Record<string, unknown>> = [
      { email, password: TEST_PASSWORD, status: 'active' },
      { email, password: TEST_PASSWORD, roleId: 'platform_super_admin' },
      { email, password: TEST_PASSWORD, emailVerified: true, email_verified_at: new Date() },
      { email, password: TEST_PASSWORD, tenantId: randomUUID(), tenant_id: randomUUID() },
      { email, password: TEST_PASSWORD, id: randomUUID() },
      { email, password: TEST_PASSWORD, mfaEnabled: true },
    ];
    for (const attempt of attempts) {
      const response = await client.post('/register', attempt);
      expect(response.status).toBe(400);
      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    }
    expect(await harness.sql('select id from users where email_normalized = $1', [email])).toEqual(
      [],
    );

    // The accepted shape is not a back door either: the stored row keeps the defaults the
    // server chose, and no membership of any kind was created alongside it.
    expect((await client.post('/register', { email, password: TEST_PASSWORD })).status).toBe(202);
    const [row] = await harness.sql<{
      id: string;
      status: string;
      email_verified_at: Date | null;
    }>('select id, status, email_verified_at from users where email_normalized = $1', [email]);
    expect(row?.status).toBe('pending_verification');
    expect(row?.email_verified_at).toBeNull();
    expect(row?.id).toBeDefined();
    const scope = { userId: row?.id ?? '', tenantId: null };
    expect(
      await harness.sql('select id from tenant_memberships where user_id = $1', [row?.id], scope),
    ).toEqual([]);
    expect(
      await harness.sql('select user_id from platform_staff_memberships where user_id = $1', [
        row?.id,
      ]),
    ).toEqual([]);
  });

  it('REG-011 SQL payloads in every registration field are stored as data, never executed', async () => {
    const client = harness.client();
    // A sentinel account whose state must survive the payloads untouched.
    const sentinel = harness.email('reg011-sentinel');
    await client.post('/register', { email: sentinel, password: TEST_PASSWORD });

    const emailPayloads = [
      `author@example.test'and'1'='1`,
      `author@example.test';drop'table'users;--`,
      `author@example.test')or('1'='1`,
    ];
    const textPayload = `'); drop table users; --`;
    const passwordPayload = `' or 1=1 -- ${'x'.repeat(20)}`;

    for (const payload of emailPayloads) {
      const response = await client.post('/register', {
        email: payload,
        password: passwordPayload,
        displayName: textPayload,
      });
      // The only two honest answers: refused by the contract, or stored as an opaque value.
      expect([202, 400]).toContain(response.status);
      expect(JSON.stringify(response.body)).not.toContain('syntax error');
      expect(JSON.stringify(response.body)).not.toContain('pg_');
    }

    // The table still exists and the sentinel still has the state this suite put it in.
    const [row] = await harness.sql<{ status: string }>(
      'select status from users where email_normalized = $1',
      [sentinel],
    );
    expect(row?.status).toBe('pending_verification');
    const total = await harness.sql<{ count: number }>('select count(*)::int as count from users');
    expect(Number(total[0]?.count ?? 0)).toBeGreaterThan(0);

    // Any payload that was accepted is in the table verbatim, which is what proves the
    // statement was parameterised: a value that had been interpreted could not appear.
    const stored = await harness.sql<{ email_display: string; display_name: string | null }>(
      `select email_display, display_name from users
        where email_display = any($1::text[])`,
      [emailPayloads],
    );
    for (const candidate of stored) {
      expect(emailPayloads).toContain(candidate.email_display);
      expect(candidate.display_name).toBe(textPayload);
    }
  });

  it('REG-012 registration is throttled through the real Redis bucket', async () => {
    const client = harness.client();
    const email = harness.email('reg012');
    const limit = harness.config.auth.sensitiveRateLimit.maxAttempts;

    for (let attempt = 1; attempt <= limit; attempt += 1) {
      expect((await client.post('/register', { email, password: TEST_PASSWORD })).status).toBe(202);
    }
    const refused = await client.post('/register', { email, password: TEST_PASSWORD });

    expect(refused.status).toBe(429);
    expect(errorCode(refused.body)).toBe('RATE_LIMITED');
    // The refusal names the bound the client has to wait for, in seconds.
    expect(retryAfterSeconds(refused.body)).toBeGreaterThan(0);
    expect(retryAfterSeconds(refused.body)).toBeLessThanOrEqual(
      harness.config.auth.sensitiveRateLimit.windowSeconds,
    );
    expect(setCookies(refused)).toEqual([]);

    // The refused attempt did no work: still one account, still one link.
    expect(
      await harness.sql('select id from users where email_normalized = $1', [email]),
    ).toHaveLength(1);
    expect(harness.capturedMessages(email)).toHaveLength(1);

    // The counter lives in Redis under the documented namespace, not in process memory.
    const keys = await harness.app.get(CacheService).getClient().keys('*');
    const bucketKey = keys.find((key) => key.includes(hashSecret(email)));
    expect(bucketKey).toBeDefined();
    expect(bucketKey ?? '').toContain('saas:rl:sensitive:registration:');
  });

  it('REG-013 the registration budget is shared by two independent app instances', async () => {
    const client = harness.client();
    const email = harness.email('reg013');
    const limit = harness.config.auth.sensitiveRateLimit.maxAttempts;

    // Spend the whole budget on the first application …
    for (let attempt = 1; attempt <= limit; attempt += 1) {
      expect((await client.post('/register', { email, password: TEST_PASSWORD })).status).toBe(202);
    }
    // … and the second application, with its own RateLimitService and its own pool, must
    // already see the exhausted window. An in-process counter could not produce this.
    const fromPeer = await peer.client().post('/register', {
      email,
      password: TEST_PASSWORD,
    });
    expect(fromPeer.status).toBe(429);
    expect(errorCode(fromPeer.body)).toBe('RATE_LIMITED');
    expect(
      await harness.sql('select id from users where email_normalized = $1', [email]),
    ).toHaveLength(1);
  });

  it('REG-014 a failed dependent insert leaves no partial registration row', async () => {
    const client = harness.client();
    const email = harness.email('reg014');

    // The verification-token insert is the last statement of the registration transaction.
    // Holding the table makes it wait, and cancelling the waiter fails it — after the
    // `users` and `user_security` inserts have already run inside that transaction.
    const response = await withTableLocked('email_verification_tokens', async () => {
      const pending = client.post('/register', { email, password: TEST_PASSWORD });
      expect(await cancelBlockedInsert('email_verification_tokens')).toBe(true);
      return await pending;
    });

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(setCookies(response)).toEqual([]);
    // The rollback is what is being asserted: no account and no token survived.
    expect(await harness.sql('select id from users where email_normalized = $1', [email])).toEqual(
      [],
    );
    expect(
      await harness.sql(
        `select t.id from email_verification_tokens t
           join users u on u.id = t.user_id
          where u.email_normalized = $1`,
        [email],
      ),
    ).toEqual([]);
    // The address is still free, so nothing half-written is blocking it.
    expect((await client.post('/register', { email, password: TEST_PASSWORD })).status).toBe(202);
  });

  it('REG-015 the registration flow logs no password, token or hash', async () => {
    const client = harness.client();
    const email = harness.email('reg015');
    await client.post('/register', { email, password: TEST_PASSWORD });
    const token = harness.capturedToken(email);
    await client.post('/email/verification/confirm', { token });

    const text = harness.logs.text();
    assertNoSecretsInText(text);
    expect(text).not.toContain(TEST_PASSWORD);
    expect(text).not.toContain(token);
    // A PHC string would be a credential-adjacent value in a log sink.
    expect(text).not.toMatch(/\$argon2id\$/u);
    // The token travels only inside the captured message.
    expect(text).not.toContain('token=');
  });
});

// ── login ───────────────────────────────────────────────────────────────────────

describe('login', () => {
  it('LOG-020 a malformed sign-in body is refused before any credential work', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log020');

    const attempts: Array<Record<string, unknown>> = [
      {},
      { email },
      { email, password: '' },
      { email, password: 'too short' },
      { password: TEST_PASSWORD },
      { email: null, password: TEST_PASSWORD },
      { email, password: 12345 },
    ];
    for (const attempt of attempts) {
      const response = await client.post('/login', attempt);
      expect(response.status).toBe(400);
      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
      expect(setCookies(response)).toEqual([]);
    }

    // No session was minted by any of them, and the account still works normally.
    expect(
      await harness.sql(
        `select id from auth_sessions
          where user_id = (select id from users where email_normalized = $1)
            and revoked_at is null`,
        [email],
      ),
    ).toEqual([]);
    await signIn(client, email);
  });

  it('LOG-021 account state is revealed only after the password verifies', async () => {
    const client = harness.client();
    const email = harness.email('log021');
    await client.post('/register', { email, password: TEST_PASSWORD });
    const wrong = 'a wrong but long passphrase';

    // Unverified account, wrong password: the state must not leak, so this is the same
    // answer an unknown address gets.
    const unverifiedWrong = await client.post('/login', { email, password: wrong });
    expect(unverifiedWrong.status).toBe(401);
    expect(errorCode(unverifiedWrong.body)).toBe('INVALID_CREDENTIALS');
    const unknown = await client.post('/login', {
      email: harness.email('log021-unknown'),
      password: wrong,
    });
    expect(unknown.status).toBe(unverifiedWrong.status);
    expect(unknown.body).toMatchObject({ error: { code: errorCode(unverifiedWrong.body) } });
    // Only a caller who proved the password learns why the account is unusable.
    const unverifiedRight = await client.post('/login', { email, password: TEST_PASSWORD });
    expect(unverifiedRight.status).toBe(403);
    expect(errorCode(unverifiedRight.body)).toBe('EMAIL_UNVERIFIED');

    // The same ordering holds for a suspended account.
    await harness.sql('update users set status = $2 where email_normalized = $1', [
      email,
      'suspended',
    ]);
    expect(errorCode((await client.post('/login', { email, password: wrong })).body)).toBe(
      'INVALID_CREDENTIALS',
    );
    const suspendedRight = await client.post('/login', { email, password: TEST_PASSWORD });
    expect(suspendedRight.status).toBe(403);
    expect(errorCode(suspendedRight.body)).toBe('ACCOUNT_SUSPENDED');
  });

  it('LOG-022 many failed attempts throttle without a permanent lockout', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log022');
    const rateLimits = harness.app.get(RateLimitService);
    const limit = harness.config.auth.loginRateLimit.maxAttempts;
    const wrong = 'a wrong but long passphrase';
    // Requests are driven over loopback by supertest, so the bucket is keyed to this address.
    const bucket = rateLimits.loginBucket(email, '127.0.0.1');

    // One typo short of the cap, then a correct password: the successful sign-in clears the
    // counter, so an honest user is never punished by their own earlier mistakes.
    for (let attempt = 1; attempt < limit; attempt += 1) {
      expect((await client.post('/login', { email, password: wrong })).status).toBe(401);
    }
    await signIn(client, email);
    for (let attempt = 1; attempt < limit; attempt += 1) {
      expect((await client.post('/login', { email, password: wrong })).status).toBe(401);
    }

    // Now spend the cap outright and the next attempt is refused.
    expect((await client.post('/login', { email, password: wrong })).status).toBe(401);
    const refused = await client.post('/login', { email, password: wrong });
    expect(refused.status).toBe(429);
    expect(errorCode(refused.body)).toBe('RATE_LIMITED');
    expect(setCookies(refused)).toEqual([]);
    // The refusal is bounded by the configured window: it is a counter with an expiry, not
    // a flag stored against the account.
    expect(retryAfterSeconds(refused.body)).toBeGreaterThan(0);
    expect(retryAfterSeconds(refused.body)).toBeLessThanOrEqual(
      harness.config.auth.loginRateLimit.windowSeconds,
    );
    // The correct password is refused too, so the throttling is real …
    expect((await client.post('/login', { email, password: TEST_PASSWORD })).status).toBe(429);

    // … but it is scoped: another address from the same client has its own budget, and so
    // does another client address for the same address — an attacker cannot lock the
    // mailbox out globally from one network position.
    const otherEmail = await registerVerified(harness.client(), 'log022-other');
    expect((await client.post('/login', { email: otherEmail, password: wrong })).status).toBe(401);
    expect((await rateLimits.peek(rateLimits.loginBucket(email, '198.51.100.9'))).allowed).toBe(
      true,
    );
    // The Redis counter is what refuses, and clearing it — the same call a successful
    // sign-in makes — restores access. Nothing about the account was locked.
    expect((await rateLimits.peek(bucket)).allowed).toBe(false);
    await rateLimits.reset(bucket);
    await signIn(client, email);
    expect(
      await harness.sql('select id from users where email_normalized = $1', [email]),
    ).toHaveLength(1);
  });

  it('LOG-023 concurrent failures are counted atomically in one Redis counter', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log023');
    const limit = harness.config.auth.loginRateLimit.maxAttempts;
    const wrong = 'a wrong but long passphrase';

    // A burst of 4× the cap at once. If the counter were read-then-written in Node, several
    // of these would read the same value and all be allowed; the atomic increment in Redis
    // is what makes the number of successes exactly the cap.
    const burst = limit * 4;
    const responses = await Promise.all(
      Array.from({ length: burst }, async () => client.post('/login', { email, password: wrong })),
    );
    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(limit);
    expect(statuses.filter((status) => status === 429)).toHaveLength(burst - limit);
    expect(statuses.filter((status) => status !== 401 && status !== 429)).toEqual([]);
    // No session was minted for the account by any of them.
    expect(
      await harness.sql(
        `select id from auth_sessions
          where user_id = (select id from users where email_normalized = $1)`,
        [email],
      ),
    ).toEqual([]);
  });

  it('LOG-024 the throttle is per operation: spending one budget leaves the others', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log024');
    const limit = harness.config.auth.sensitiveRateLimit.maxAttempts;

    // Spend the password-reset budget for this address.
    for (let attempt = 1; attempt <= limit; attempt += 1) {
      expect((await client.post('/password/forgot', { email })).status).toBe(202);
    }
    expect((await client.post('/password/forgot', { email })).status).toBe(429);

    // The verification-request operation is a different key, so it is untouched …
    expect((await client.post('/email/verification/request', { email })).status).toBe(202);
    // … and so is the login bucket.
    expect(
      (await client.post('/login', { email, password: 'a wrong but long passphrase' })).status,
    ).toBe(401);
  });

  it('LOG-025 the login budget is shared by two independent app instances', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log025');
    const limit = harness.config.auth.loginRateLimit.maxAttempts;
    const wrong = 'a wrong but long passphrase';

    for (let attempt = 1; attempt <= limit; attempt += 1) {
      expect((await client.post('/login', { email, password: wrong })).status).toBe(401);
    }
    expect((await client.post('/login', { email, password: wrong })).status).toBe(429);

    // A second process, with its own pool and its own RateLimitService, must refuse on its
    // first attempt: one Redis window is one budget for the whole deployment.
    const fromPeer = await peer.client().post('/login', { email, password: wrong });
    expect(fromPeer.status).toBe(429);
    expect(errorCode(fromPeer.body)).toBe('RATE_LIMITED');
  });

  it('LOG-026 a refused sign-in is recorded against the account with no credential', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log026');
    await signIn(client, email);
    const userId = await currentUserId(client);
    const wrong = 'a wrong but long passphrase';

    expect((await client.post('/login', { email, password: wrong })).status).toBe(401);

    const events = await harness.sql<{ action: string; outcome: string; metadata: unknown }>(
      `select action, outcome, metadata from audit_events
        where actor_id = $1 and action = 'auth.login' and outcome = 'denied'`,
      [userId],
      { userId, tenantId: null },
    );
    expect(events.length).toBeGreaterThan(0);
    const recorded = JSON.stringify(events);
    expect(recorded).toContain('invalid_credentials');
    // A refusal records a machine-readable reason, never the credential that failed.
    expect(recorded).not.toContain(wrong);
    expect(recorded).not.toContain(TEST_PASSWORD);
  });

  it('LOG-027 a failed sign-in does not revoke the session the caller already holds', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log027');
    await signIn(client, email);
    const session = client.snapshot();
    const userId = await currentUserId(client);

    const failed = await client.post('/login', {
      email,
      password: 'a wrong but long passphrase',
    });
    expect(failed.status).toBe(401);
    // Only a *successful* sign-in supersedes the presented session. A failure must not be a
    // way to end someone else's session with a stolen cookie.
    expect(client.snapshot()).toEqual(session);
    expect((await client.get('/me')).status).toBe(200);
    const live = await harness.sql<{ revoked_at: Date | null }>(
      'select revoked_at from auth_sessions where user_id = $1',
      [userId],
      { userId, tenantId: null },
    );
    expect(live.every((row) => row.revoked_at === null)).toBe(true);
  });

  it('LOG-028 sign-in cannot be mass-assigned into a higher authentication level', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log028');

    const attempts: Array<Record<string, unknown>> = [
      { email, password: TEST_PASSWORD, authLevel: 'mfa' },
      { email, password: TEST_PASSWORD, mfaSatisfied: true },
      { email, password: TEST_PASSWORD, role: 'platform_super_admin' },
      { email, password: TEST_PASSWORD, sessionId: randomUUID() },
      { email, password: TEST_PASSWORD, tenantId: randomUUID() },
    ];
    for (const attempt of attempts) {
      const response = await client.post('/login', attempt);
      expect(response.status).toBe(400);
      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
      expect(setCookies(response)).toEqual([]);
    }
    expect(
      await harness.sql(
        `select id from auth_sessions
          where user_id = (select id from users where email_normalized = $1)`,
        [email],
      ),
    ).toEqual([]);
    // The honest body still works, and the auth level it produces is the server's decision.
    await signIn(client, email);
    const [session] = await harness.sql<{ auth_level: string }>(
      `select auth_level from auth_sessions
        where user_id = (select id from users where email_normalized = $1)
          and revoked_at is null`,
      [email],
    );
    expect(session?.auth_level).toBe('mfa');
  });

  it('LOG-029 with the rate-limit store unreachable, authentication fails closed', async () => {
    const email = await registerVerified(harness.client(), 'log029');
    // The store is made genuinely unreachable for this one application: its Redis client is
    // closed, so every later command fails exactly as it would against a dead port. Nothing
    // is stubbed — the limiter takes its own `status !== 'ready'` path.
    await degraded.app.get(CacheService).getClient().disconnect();

    const login = await degraded.client().post('/login', { email, password: TEST_PASSWORD });
    // Not a 200, and not a 401 either: the attempt is refused because it could not be
    // counted, which is the documented fail-closed behaviour.
    expect(login.status).toBe(429);
    expect(errorCode(login.body)).toBe('RATE_LIMITED');
    expect(setCookies(login)).toEqual([]);

    // Registration is refused the same way and therefore sends nothing.
    const unclaimed = harness.email('log029-unclaimed');
    const registered = await degraded.client().post('/register', {
      email: unclaimed,
      password: TEST_PASSWORD,
    });
    expect(registered.status).toBe(429);
    expect(degraded.capturedMessages(unclaimed)).toHaveLength(0);

    // No session exists for the account, so the failure did not authenticate anyone.
    expect(
      await harness.sql(
        `select id from auth_sessions
          where user_id = (select id from users where email_normalized = $1)`,
        [email],
      ),
    ).toEqual([]);
    // The documented fallback is visible in the log: a warning carrying the decision basis,
    // with no key, no address and no credential in it.
    const lines = degraded.logs
      .lines()
      .filter((line) => String(line['msg']).includes('Rate limit store unavailable'));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines[0]).toMatchObject({ basis: 'store_unavailable', component: 'rate-limit' });
    expect(JSON.stringify(lines)).not.toContain(email);
    expect(JSON.stringify(lines)).not.toContain(TEST_PASSWORD);
  });

  it('LOG-030 a failed dependent insert leaves no partial session behind', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log030');
    const userId = await currentUserIdAfterLogin(client, email);
    const before = await harness.sql<{ last_login_at: Date | null }>(
      'select last_login_at from users where id = $1',
      [userId],
    );
    // The sessions that legitimately exist before the failing attempt.
    const sessionsBefore = await harness.sql<{ id: string }>(
      'select id from auth_sessions where user_id = $1 order by id',
      [userId],
    );

    const fresh = harness.client();
    const response = await withTableLocked('auth_sessions', async () => {
      const pending = fresh.post('/login', { email, password: TEST_PASSWORD });
      expect(await cancelBlockedInsert('auth_sessions')).toBe(true);
      return await pending;
    });

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(setCookies(response)).toEqual([]);
    // The session insert is the first statement of the login transaction, so nothing else
    // in it can have been committed; and nothing from it may linger.
    const after = await harness.sql<{ last_login_at: Date | null }>(
      'select last_login_at from users where id = $1',
      [userId],
    );
    expect(after[0]?.last_login_at ?? null).toEqual(before[0]?.last_login_at ?? null);
    const sessionsAfter = await harness.sql<{ id: string }>(
      'select id from auth_sessions where user_id = $1 order by id',
      [userId],
    );
    expect(sessionsAfter).toEqual(sessionsBefore);
    // The account is still usable: a failed transaction left no partial state behind.
    await signIn(fresh, email);
  });

  it(
    'LOG-031 an unknown address and a wrong password answer alike and take alike',
    { timeout: 60_000 },
    async () => {
      const client = harness.client();
      const email = await registerVerified(client, 'log031');
      const wrong = 'a wrong but long passphrase';

      // One warm-up per path: the dummy verify hashes its fixed string on first use, and that
      // one-off cost must not be counted as a difference between the two answers.
      await client.post('/login', { email, password: wrong });
      await client.post('/login', { email: harness.email('log031-warm'), password: wrong });

      const median = (values: number[]): number => {
        const sorted = [...values].sort((left, right) => left - right);
        const middle = Math.floor(sorted.length / 2);
        return sorted[middle] ?? 0;
      };

      const knownTimings: number[] = [];
      const unknownTimings: number[] = [];
      const shapes: string[] = [];
      const statuses: number[] = [];

      // Eight measurements each, with a distinct unknown address per attempt so neither side
      // runs into its own rate-limit bucket while being measured.
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const knownStarted = performance.now();
        const known = await client.post('/login', { email, password: wrong });
        knownTimings.push(performance.now() - knownStarted);
        statuses.push(known.status);
        shapes.push(envelopeShape(known.body));

        const unknownStarted = performance.now();
        const unknown = await client.post('/login', {
          email: harness.email(`log031-unknown-${attempt}`),
          password: wrong,
        });
        unknownTimings.push(performance.now() - unknownStarted);
        statuses.push(unknown.status);
        shapes.push(envelopeShape(unknown.body));
      }

      // Identical status, code and message for every pair: nothing distinguishes the two.
      expect(new Set(statuses)).toEqual(new Set([401]));
      expect(new Set(shapes).size).toBe(1);
      expect(knownTimings).toHaveLength(8);
      expect(unknownTimings).toHaveLength(8);

      // The dummy verification exists so the two paths cost the same order of magnitude.
      // Measured on the reference host, eight samples per path, medians:
      //   wrong password for an existing address  ~217 ms  (samples 184–261 ms)
      //   same password for an unknown address    ~205 ms  (samples 165–245 ms)
      // — a ratio of about 1.06, with the argon2id verification dominating both. The bound is
      // deliberately generous ("same band", not a pinned ratio): a tight ratio would fail on a
      // loaded machine. It still catches the defect it is for, because skipping the dummy
      // verify removes ~200 ms from one side and no plausible scheduling noise hides that.
      const knownMedian = median(knownTimings);
      const unknownMedian = median(unknownTimings);
      const ratio =
        Math.max(knownMedian, unknownMedian) / Math.max(1, Math.min(knownMedian, unknownMedian));
      expect(
        ratio,
        `unknown-address median ${unknownMedian.toFixed(1)} ms vs wrong-password median ${knownMedian.toFixed(1)} ms`,
      ).toBeLessThan(3);
    },
  );

  it('LOG-032 an active account with a suspended membership can sign in but cannot use the tenant', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log032');
    const userId = await currentUserIdAfterLogin(client, email);
    const tenantId = await createTenantWithSuspendedMembership(userId, 'log032');

    // The account itself is global and healthy, so authentication succeeds …
    const fresh = harness.client();
    await signIn(fresh, email);
    const me = await fresh.get('/me');
    expect(me.status).toBe(200);
    expect(stringField(objectField(me.body, 'user') ?? {}, 'status')).toBe('active');
    // … and that answer does not advertise the suspended tenant as usable. Note what is
    // *not* asserted here: that the membership is listed with status `suspended`.
    // `MEMBERSHIPS_SQL` inner-joins `tenants`, and migration 0004's tenant SELECT policy only
    // exposes a tenant the caller holds an *active* membership in, so a suspended membership
    // cannot reach `/auth/me` at all — which also makes the `suspended` arm of the response
    // contract unreachable. Fixing that needs an RLS policy change in
    // `apps/api/migrations/`, which is outside this assignment; the property the catalogue
    // requires of LOG-032 is that the tenant cannot be *used*, which is asserted below.
    const memberships = me.body['memberships'];
    expect(Array.isArray(memberships)).toBe(true);
    const listed = (memberships as Array<Record<string, unknown>>).find(
      (membership) => membership['tenantId'] === tenantId,
    );
    expect(listed?.['status']).not.toBe('active');

    // But it buys nothing: resolving that tenant as context is refused.
    const authorization = harness.app.get(AuthorizationService);
    await expect(authorization.resolveTenantContext(userId, tenantId)).rejects.toBeInstanceOf(
      MembershipRequiredError,
    );
    await expect(authorization.resolveTenantContext(userId, tenantId)).rejects.toMatchObject({
      reason: 'membership_suspended',
    });
    // And with the tenant not named at all, the only membership is still not usable.
    await expect(authorization.resolveTenantContext(userId, null)).rejects.toMatchObject({
      reason: 'membership_suspended',
    });
  });

  it('LOG-033 an account with no local credential answers generically', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log033');
    // An operator-owned or federated account: no password hash, so no password can be right.
    await harness.sql(
      'update users set password_hash = null, password_algorithm = null where email_normalized = $1',
      [email],
    );

    const attempt = await client.post('/login', { email, password: TEST_PASSWORD });

    expect(attempt.status).toBe(401);
    expect(errorCode(attempt.body)).toBe('INVALID_CREDENTIALS');
    expect(setCookies(attempt)).toEqual([]);
    // Byte-for-byte the answer an unknown address gets: no hint that the account exists.
    const unknown = await client.post('/login', {
      email: harness.email('log033-unknown'),
      password: TEST_PASSWORD,
    });
    expect(unknown.status).toBe(attempt.status);
    expect(errorMessage(unknown.body)).toBe(errorMessage(attempt.body));
  });

  it('LOG-034 the sign-in flow logs no password, session secret or CSRF secret', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log034');
    await signIn(client, email);
    const sessionSecret = client.cookie(harness.config.auth.sessionCookieName) ?? '';
    const csrfSecret = client.cookie(harness.config.auth.csrfCookieName) ?? '';
    await client.post('/login', { email, password: 'a wrong but long passphrase' });
    await client.get('/me');
    await client.get('/sessions');
    await client.post('/logout');

    const text = harness.logs.text();
    assertNoSecretsInText(text);
    for (const secret of [TEST_PASSWORD, sessionSecret, csrfSecret]) {
      expect(secret).not.toBe('');
      expect(text).not.toContain(secret);
    }
    // Not even the cookie names appear with a value beside them: the request log records
    // method, path, status and duration only.
    expect(text).not.toContain(`${harness.config.auth.sessionCookieName}=`);
    expect(text).not.toContain(`${harness.config.auth.csrfCookieName}=`);
  });

  it('LOG-035 the session secret appears in no body and in no script-readable cookie', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log035');

    const response = await client.post('/login', { email, password: TEST_PASSWORD });
    expect(response.status).toBe(200);
    const secret = client.cookie(harness.config.auth.sessionCookieName) ?? '';
    expect(secret).not.toBe('');

    // 1. Nowhere in the JSON body, and nowhere in any header other than the cookie that
    //    carries it — that is what keeps it out of a document, a fetch response or a log.
    expect(JSON.stringify(response.body)).not.toContain(secret);
    expect(JSON.stringify(response.body)).not.toContain(hashSecret(secret));
    for (const [name, value] of Object.entries(response.headers)) {
      if (name.toLowerCase() === 'set-cookie') {
        continue;
      }
      expect(JSON.stringify(value)).not.toContain(secret);
    }
    // A response that must be replayed by hand (no-store) rather than cached and re-served.
    expect(response.headers['cache-control']).toBe('no-store');

    // 2. The only browser-readable cookie is the CSRF one, and it does not carry the
    //    session secret. The session cookie itself is HttpOnly, host-only and SameSite.
    const lines = setCookies(response);
    const sessionLine = lines.find((line) =>
      line.startsWith(`${harness.config.auth.sessionCookieName}=`),
    );
    const csrfLine = lines.find((line) =>
      line.startsWith(`${harness.config.auth.csrfCookieName}=`),
    );
    expect(sessionLine).toBeDefined();
    expect(csrfLine).toBeDefined();
    expect(sessionLine).toContain('HttpOnly');
    expect(sessionLine).toContain('SameSite=Lax');
    expect(sessionLine).not.toContain('Domain=');
    expect(csrfLine).not.toContain('HttpOnly');
    expect(csrfLine).not.toContain(secret);
    const readable = lines.filter((line) => !line.includes('HttpOnly'));
    expect(readable).toEqual([csrfLine]);

    // 3. A later authenticated response does not hand it back either.
    const me = await client.get('/me');
    expect(JSON.stringify(me.body)).not.toContain(secret);
    const sessions = await client.get('/sessions');
    expect(JSON.stringify(sessions.body)).not.toContain(secret);
    expect(JSON.stringify(sessions.body)).not.toContain(hashSecret(secret));
  });
});

/**
 * Creates a tenant with one suspended membership for `userId`.
 *
 * Both policies are satisfied the way onboarding satisfies them: the tenants insert runs
 * with the acting user set, and the membership insert runs with that tenant adopted as the
 * transaction's tenant. The tenant and the membership are deliberately left behind —
 * migration 0004 grants no DELETE policy on either table, exactly as
 * `authorization.test.ts` documents.
 */
async function createTenantWithSuspendedMembership(userId: string, label: string): Promise<string> {
  const tenantId = randomUUID();
  const client = await database().connect();
  try {
    await withTransaction(client, { userId, tenantId: null }, async (tx) => {
      await tx.query('insert into tenants (id, name, slug) values ($1, $2, $3)', [
        tenantId,
        `Phase 4 abuse ${label}`,
        `p4-abuse-${label}-${randomUUID().slice(0, 8)}`,
      ]);
      await tx.query(`select set_config($1, $2, true)`, [SCOPE_SETTING_KEYS.tenantId, tenantId]);
      await tx.query(
        `insert into tenant_memberships (tenant_id, user_id, role_id, status)
         values ($1, $2, 'tenant_owner', 'suspended')`,
        [tenantId, userId],
      );
    });
  } finally {
    client.release();
  }
  return tenantId;
}

// ── email verification ──────────────────────────────────────────────────────────

describe('email verification', () => {
  it('VER-056 a request for an already-verified address answers generically and mints nothing', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'ver056');
    const tokensBefore = await harness.sql<{ n: number }>(
      `select count(*)::int as n from email_verification_tokens
        where user_id = (select id from users where email_normalized = $1)`,
      [email],
    );

    const response = await client.post('/email/verification/request', { email });

    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({ status: 'accepted' });
    // The answer is the same one an unknown address gets, and no mail was sent.
    expect(harness.capturedMessages(email)).toHaveLength(1);
    const tokensAfter = await harness.sql<{ n: number }>(
      `select count(*)::int as n from email_verification_tokens
        where user_id = (select id from users where email_normalized = $1)`,
      [email],
    );
    expect(tokensAfter[0]?.n).toBe(tokensBefore[0]?.n);
    // Nothing about the account's verified state changed.
    const [account] = await harness.sql<{ status: string; email_verified_at: Date | null }>(
      'select status, email_verified_at from users where email_normalized = $1',
      [email],
    );
    expect(account?.status).toBe('active');
    expect(account?.email_verified_at).not.toBeNull();
  });

  it('VER-057 two concurrent confirmations of one link let exactly one win', async () => {
    const email = harness.email('ver057');
    const registrar = harness.client();
    await registrar.post('/register', { email, password: TEST_PASSWORD });
    const token = harness.capturedToken(email);

    // Two independent clients, one link, fired together. The guarded UPDATE is the verdict,
    // so the loser cannot also activate the account.
    const [first, second] = await Promise.all([
      registrar.post('/email/verification/confirm', { token }),
      harness.client().post('/email/verification/confirm', { token }),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 400]);
    const [account] = await harness.sql<{ status: string }>(
      'select status from users where email_normalized = $1',
      [email],
    );
    expect(account?.status).toBe('active');
    const consumed = await harness.sql<{ consumed_at: Date | null }>(
      'select consumed_at from email_verification_tokens where token_hash = $1',
      [hashSecret(token)],
    );
    expect(consumed).toHaveLength(1);
    expect(consumed[0]?.consumed_at).not.toBeNull();
  });

  it('VER-058 every unusable link produces the same refusal envelope', async () => {
    const client = harness.client();
    const email = harness.email('ver058');
    await client.post('/register', { email, password: TEST_PASSWORD });
    const superseded = harness.capturedToken(email);
    // A second request supersedes the first link.
    await client.post('/email/verification/request', { email });
    const current = harness.capturedToken(email);
    expect(current).not.toBe(superseded);

    const never = generateSecret().secret;
    const answers = [
      await client.post('/email/verification/confirm', { token: never }),
      await client.post('/email/verification/confirm', { token: superseded }),
    ];

    // Consume the live link, then replay it: a fifth kind of unusable token.
    expect((await client.post('/email/verification/confirm', { token: current })).status).toBe(200);
    answers.push(await client.post('/email/verification/confirm', { token: current }));

    // And an expired one.
    const other = harness.email('ver058-expired');
    await client.post('/register', { email: other, password: TEST_PASSWORD });
    const expired = harness.capturedToken(other);
    await harness.sql(
      `update email_verification_tokens set expires_at = now() - interval '1 minute'
        where token_hash = $1`,
      [hashSecret(expired)],
    );
    answers.push(await client.post('/email/verification/confirm', { token: expired }));

    for (const answer of answers) {
      expect(answer.status).toBe(400);
      expect(errorCode(answer.body)).toBe('VALIDATION_ERROR');
    }
    // Identical outside the machine-readable cause in `details`: the endpoint cannot be
    // used to tell "never existed" from "already used" or "too old".
    const publicShape = answers.map((answer) =>
      JSON.stringify({ code: errorCode(answer.body), message: errorMessage(answer.body) }),
    );
    expect(new Set(publicShape).size).toBe(1);
    // The reasons themselves stay distinguishable for the client and for the audit trail,
    // which is the point of putting them in `details` rather than the message.
    expect(answers.map((answer) => refusalReason(answer.body))).toEqual([
      'unknown',
      'superseded',
      'already_consumed',
      'expired',
    ]);
  });

  it('VER-059 the verification token is stored only as a digest', async () => {
    const client = harness.client();
    const email = harness.email('ver059');
    await client.post('/register', { email, password: TEST_PASSWORD });
    const token = harness.capturedToken(email);

    const rows = await harness.sql<{ token_hash: string; row: string }>(
      `select token_hash, to_jsonb(t)::text as row from email_verification_tokens t
        where user_id = (select id from users where email_normalized = $1)`,
      [email],
    );
    expect(rows).toHaveLength(1);
    const stored = rows[0];
    // The digest is what the column holds; the value the user received cannot be recovered
    // from it, and appears in no column of the row.
    expect(stored?.token_hash).toBe(hashSecret(token));
    expect(stored?.token_hash).not.toBe(token);
    expect(stored?.row ?? '').not.toContain(token);
    expect(stored?.row ?? '').toContain(hashSecret(token));
    // It is a SHA-256 hex digest, not the token with a prefix.
    expect(stored?.token_hash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('VER-060 single-use verification holds across two independent app instances', async () => {
    const email = harness.email('ver060');
    await harness.client().post('/register', { email, password: TEST_PASSWORD });
    const token = harness.capturedToken(email);

    // One confirmation per process, at the same time. Single use is enforced by the row, not
    // by anything held in memory in one application, so exactly one of them may win.
    const [here, there] = await Promise.all([
      harness.client().post('/email/verification/confirm', { token }),
      peer.client().post('/email/verification/confirm', { token }),
    ]);

    expect([here.status, there.status].sort()).toEqual([200, 400]);
    const consumed = await harness.sql<{ n: number }>(
      `select count(*)::int as n from email_verification_tokens
        where token_hash = $1 and consumed_at is not null`,
      [hashSecret(token)],
    );
    expect(consumed[0]?.n).toBe(1);
  });
});

// ── password reset and change ──────────────────────────────────────────────────

describe('password reset and change', () => {
  it('PWD-069 the forgot-password flow is throttled and a refused attempt sends no mail', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd069');
    const limit = harness.config.auth.sensitiveRateLimit.maxAttempts;

    for (let attempt = 1; attempt <= limit; attempt += 1) {
      expect((await client.post('/password/forgot', { email })).status).toBe(202);
    }
    expect(resetLinkMails(email)).toHaveLength(limit);

    const refused = await client.post('/password/forgot', { email });
    expect(refused.status).toBe(429);
    expect(errorCode(refused.body)).toBe('RATE_LIMITED');
    expect(retryAfterSeconds(refused.body)).toBeGreaterThan(0);
    expect(retryAfterSeconds(refused.body)).toBeLessThanOrEqual(
      harness.config.auth.sensitiveRateLimit.windowSeconds,
    );
    // The refusal is what stops the mail: no message, no token, no message sent.
    expect(resetLinkMails(email)).toHaveLength(limit);
    const tokens = await harness.sql<{ n: number }>(
      `select count(*)::int as n from password_reset_tokens
        where user_id = (select id from users where email_normalized = $1)`,
      [email],
    );
    expect(tokens[0]?.n).toBe(limit);
  });

  it('PWD-070 two concurrent resets with one token let exactly one win', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd070');
    await client.post('/password/forgot', { email });
    const token = harness.capturedToken(email);
    const firstPassword = 'the first racing passphrase';
    const secondPassword = 'the second racing passphrase';

    // Two new passwords, one token, fired together: the guarded consumption lets one through.
    const [first, second] = await Promise.all([
      client.post('/password/reset', { token, password: firstPassword }),
      harness.client().post('/password/reset', { token, password: secondPassword }),
    ]);
    expect([first.status, second.status].sort()).toEqual([204, 400]);

    // Exactly one of the two passwords is now the account's, and the other never applied.
    const outcomes = await Promise.all(
      [firstPassword, secondPassword].map(
        async (password) => (await harness.client().post('/login', { email, password })).status,
      ),
    );
    expect(outcomes.filter((status) => status === 200)).toHaveLength(1);
    expect(outcomes.filter((status) => status === 401)).toHaveLength(1);
    expect((await harness.client().post('/login', { email, password: TEST_PASSWORD })).status).toBe(
      401,
    );
  });

  it('PWD-071 a completed reset does not lift a suspension', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd071');
    await harness.sql('update users set status = $2 where email_normalized = $1', [
      email,
      'suspended',
    ]);

    await client.post('/password/forgot', { email });
    const token = harness.capturedToken(email);
    const newPassword = 'a reset while suspended';
    // The mailbox is proved, so the password does change …
    expect((await client.post('/password/reset', { token, password: newPassword })).status).toBe(
      204,
    );

    // … but the account is still suspended, so the new credential buys nothing.
    const [account] = await harness.sql<{ status: string }>(
      'select status from users where email_normalized = $1',
      [email],
    );
    expect(account?.status).toBe('suspended');
    const login = await harness.client().post('/login', { email, password: newPassword });
    expect(login.status).toBe(403);
    expect(errorCode(login.body)).toBe('ACCOUNT_SUSPENDED');
  });

  it('PWD-072 changing the password needs a stepped-up session and refuses mass assignment', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd072');
    await signIn(client, email);

    // Enrol a second factor so a `primary` challenge session exists to test with.
    const enrolment = await client.post('/mfa/enrollment');
    expect(enrolment.status).toBe(200);
    const seed = stringField(enrolment.body, 'manualEntryKey') ?? '';
    expect(seed).not.toBe('');
    expect(
      (await client.post('/mfa/enrollment/confirm', { code: generateSync({ secret: seed }) }))
        .status,
    ).toBe(200);

    // A session that has proved only one factor may not rotate the password, even holding
    // the correct current password: the cookie alone must not be enough.
    const challenge = harness.client();
    const login = await challenge.post('/login', { email, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
    expect(stringField(login.body, 'status')).toBe('mfa_required');
    const fromChallenge = await challenge.post('/password/change', {
      currentPassword: TEST_PASSWORD,
      newPassword: 'a replacement key for pwd072',
    });
    expect(fromChallenge.status).toBe(403);
    expect(errorCode(fromChallenge.body)).toBe('MFA_REQUIRED');

    // Complete the challenge, then try to hand the body fields the route does not accept.
    expect(
      (await challenge.post('/mfa/verify', { code: generateSync({ secret: seed }) })).status,
    ).toBe(200);
    const assigned = await challenge.post('/password/change', {
      currentPassword: TEST_PASSWORD,
      newPassword: 'a replacement key for pwd072',
      userId: randomUUID(),
      roleId: 'platform_super_admin',
    });
    expect(assigned.status).toBe(400);
    expect(errorCode(assigned.body)).toBe('VALIDATION_ERROR');

    // The honest request works, and the old password stops working.
    const changed = await challenge.post('/password/change', {
      currentPassword: TEST_PASSWORD,
      newPassword: 'a replacement key for pwd072',
    });
    expect(changed.status).toBe(204);
    expect(
      (await harness.client().post('/login', { email, password: TEST_PASSWORD })).status,
    ).not.toBe(200);
  });

  it('PWD-073 a password change stores a fresh hash and records when it happened', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd073');
    await signIn(client, email);
    const newPassword = 'a brand new long passphrase';

    const [before] = await harness.sql<{
      password_hash: string;
      password_changed_at: Date | null;
    }>(
      `select u.password_hash, s.password_changed_at
         from users u join user_security s on s.user_id = u.id
        where u.email_normalized = $1`,
      [email],
    );
    expect(before?.password_hash ?? '').not.toBe('');

    expect(
      (
        await client.post('/password/change', {
          currentPassword: TEST_PASSWORD,
          newPassword,
        })
      ).status,
    ).toBe(204);

    const [after] = await harness.sql<{ password_hash: string; password_changed_at: Date | null }>(
      `select u.password_hash, s.password_changed_at
         from users u join user_security s on s.user_id = u.id
        where u.email_normalized = $1`,
      [email],
    );
    // A new hash for the new password: not the previous one, and not a plaintext anything.
    expect(after?.password_hash).toBeDefined();
    expect(after?.password_hash).not.toBe(before?.password_hash);
    expect(after?.password_hash).toMatch(/^\$argon2id\$/u);
    expect(after?.password_hash ?? '').not.toContain(newPassword);
    expect(await verifyArgon2(after?.password_hash ?? '', newPassword)).toBe(true);
    expect(await verifyArgon2(after?.password_hash ?? '', TEST_PASSWORD)).toBe(false);
    // The change is timestamped, which is what makes a stale-hash policy possible later.
    expect(after?.password_changed_at).not.toBeNull();
    expect(
      (after?.password_changed_at?.getTime() ?? 0) >= (before?.password_changed_at?.getTime() ?? 0),
    ).toBe(true);
  });

  it('PWD-074 a reset request for an unknown address is indistinguishable from a known one', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd074');
    const unknown = harness.email('pwd074-unknown');

    const known = await client.post('/password/forgot', { email });
    const stranger = await client.post('/password/forgot', { email: unknown });

    expect(known.status).toBe(202);
    expect(stranger.status).toBe(known.status);
    expect(stranger.body).toEqual(known.body);
    expect(JSON.stringify(stranger.body)).not.toContain(unknown);
    // The known address got a link; the unknown one got nothing at all.
    expect(resetLinkMails(email)).toHaveLength(1);
    expect(resetLinkMails(unknown)).toHaveLength(0);
    const rows = await harness.sql<{ id: string }>(
      `select t.id from password_reset_tokens t
         join users u on u.id = t.user_id
        where u.email_normalized = $1`,
      [unknown],
    );
    expect(rows).toEqual([]);
  });

  it('PWD-075 the reset and change flows log no password, token or hash', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd075');
    await signIn(client, email);
    await client.post('/password/forgot', { email });
    const resetToken = harness.capturedToken(email);
    const firstPassword = 'the first reset passphrase';
    const secondPassword = 'the second reset passphrase';
    await client.post('/password/reset', { token: resetToken, password: firstPassword });

    const refreshed = harness.client();
    await signIn(refreshed, email, firstPassword);
    await refreshed.post('/password/change', {
      currentPassword: firstPassword,
      newPassword: secondPassword,
    });

    const text = harness.logs.text();
    assertNoSecretsInText(text);
    for (const secret of [TEST_PASSWORD, firstPassword, secondPassword, resetToken]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/\$argon2id\$/u);
    // A reset link only ever exists inside the captured message.
    expect(text).not.toContain('reset-password');
    expect(text).not.toContain('token=');
  });
});
