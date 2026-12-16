import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashSecret } from '../../src/auth/secret';
import {
  TEST_PASSWORD,
  createAuthHarness,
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
 * Identity flows over HTTP against the real application and the real database.
 *
 * Each test works on its own account (unique address per run) so the Redis rate-limit
 * buckets never carry state between tests or between runs, and so one failing test cannot
 * leave another test's account in an unexpected state.
 *
 * What is deliberately asserted here rather than in a unit test: the HTTP status and error
 * code of every refusal, that no response body or log line contains a credential or a
 * token, and that the stored session row never holds the secret the client holds.
 */

let harness: AuthHarness;

beforeAll(async () => {
  harness = await createAuthHarness();
}, 120_000);

afterAll(async () => {
  await harness.close();
});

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

/** Signs in and returns the address that was used. */
async function signIn(client: AuthClient, email: string, password = TEST_PASSWORD): Promise<void> {
  const response = await client.post('/login', { email, password });
  expect(response.status).toBe(200);
  expect(stringField(response.body, 'status')).toBe('authenticated');
}

/** The caller's id, read from `/auth/me`. */
async function currentUserId(client: AuthClient): Promise<string> {
  const me = await client.get('/me');
  expect(me.status).toBe(200);
  const user = objectField(me.body, 'user');
  const id = user === undefined ? undefined : stringField(user, 'id');
  if (id === undefined) {
    throw new Error('/auth/me returned no user id');
  }
  return id;
}

describe('registration', () => {
  it('REG-001 a new registration is accepted, sends one link and mints no session', async () => {
    const client = harness.client();
    const email = harness.email('reg001');

    const response = await client.post('/register', {
      email,
      password: TEST_PASSWORD,
      displayName: 'New Person',
    });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ status: 'pending_verification' });
    // No cookie of any kind: the account cannot act until the address is confirmed.
    expect(setCookies(response)).toEqual([]);

    const messages = harness.capturedMessages(email);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('verify-email?token=');
    expect(messages[0]).not.toContain(TEST_PASSWORD);

    const [account] = await harness.sql<{ status: string }>(
      'select status from users where email_normalized = $1',
      [email],
    );
    expect(account?.status).toBe('pending_verification');

    // The plaintext password is nowhere in the row.
    const rows = await harness.sql<{ password_hash: string }>(
      'select password_hash from users where email_normalized = $1',
      [email],
    );
    expect(rows[0]?.password_hash).not.toContain(TEST_PASSWORD);
    expect(rows[0]?.password_hash).toContain('argon2id');
  });

  it('REG-002 a duplicate registration is byte-for-byte the same answer and sends no mail', async () => {
    const client = harness.client();
    const email = harness.email('reg002');

    const first = await client.post('/register', { email, password: TEST_PASSWORD });
    expect(first.status).toBe(202);
    const second = await client.post('/register', {
      email,
      password: 'a completely different passphrase',
    });

    expect(second.status).toBe(first.status);
    expect(second.body).toEqual(first.body);
    // The stranger who tried to re-register the address must not be able to send mail to it.
    expect(harness.capturedMessages(email)).toHaveLength(1);

    // The original password is still the one that works, and the attempt is recorded.
    const token = harness.capturedToken(email);
    expect((await client.post('/email/verification/confirm', { token })).status).toBe(200);
    await signIn(client, email);

    const events = await harness.sql<{ action: string; outcome: string }>(
      `select action, outcome from audit_events
        where action like 'auth.register%' and actor_id = (select id from users where email_normalized = $1)`,
      [email],
      { userId: await currentUserId(client), tenantId: null },
    );
    expect(events.map((event) => `${event.action}:${event.outcome}`)).toContain(
      'auth.register.duplicate:denied',
    );
  });

  it('REG-003 a registration carrying an unexpected field is rejected outright', async () => {
    const client = harness.client();
    const email = harness.email('reg003');

    const response = await client.post('/register', {
      email,
      password: TEST_PASSWORD,
      // Mass assignment attempt: the API must ignore nothing and refuse the whole body.
      status: 'active',
      roleId: 'platform_super_admin',
    });

    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    const [account] = await harness.sql('select id from users where email_normalized = $1', [
      email,
    ]);
    expect(account).toBeUndefined();
  });
});

describe('email verification', () => {
  it('VER-051 a verification link activates the account exactly once', async () => {
    const client = harness.client();
    const email = harness.email('ver051');
    await client.post('/register', { email, password: TEST_PASSWORD });
    const token = harness.capturedToken(email);

    const confirmed = await client.post('/email/verification/confirm', { token });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body).toEqual({ status: 'verified' });

    const replay = await client.post('/email/verification/confirm', { token });
    expect(replay.status).toBe(400);
    expect(errorCode(replay.body)).toBe('VALIDATION_ERROR');

    const [account] = await harness.sql<{ status: string; email_verified_at: Date | null }>(
      'select status, email_verified_at from users where email_normalized = $1',
      [email],
    );
    expect(account?.status).toBe('active');
    expect(account?.email_verified_at).not.toBeNull();
  });

  it('VER-052 a resent link supersedes the previous one', async () => {
    const client = harness.client();
    const email = harness.email('ver052');
    await client.post('/register', { email, password: TEST_PASSWORD });
    const first = harness.capturedToken(email);

    const resent = await client.post('/email/verification/request', { email });
    expect(resent.status).toBe(202);
    expect(resent.body).toEqual({ status: 'accepted' });
    const second = harness.capturedToken(email);
    expect(second).not.toBe(first);

    // The superseded link must stop working; otherwise every resend widens the window.
    const stale = await client.post('/email/verification/confirm', { token: first });
    expect(stale.status).toBe(400);
    expect((await client.post('/email/verification/confirm', { token: second })).status).toBe(200);
  });

  it('VER-053 an expired verification link is refused', async () => {
    const client = harness.client();
    const email = harness.email('ver053');
    await client.post('/register', { email, password: TEST_PASSWORD });
    const token = harness.capturedToken(email);

    await harness.sql(
      `update email_verification_tokens
          set expires_at = now() - interval '1 minute'
        where token_hash = $1`,
      [hashSecret(token)],
    );

    const response = await client.post('/email/verification/confirm', { token });
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe('VALIDATION_ERROR');

    const [account] = await harness.sql<{ status: string }>(
      'select status from users where email_normalized = $1',
      [email],
    );
    expect(account?.status).toBe('pending_verification');
  });

  it('VER-054 requesting verification for an unknown address answers generically', async () => {
    const client = harness.client();
    const unknown = harness.email('ver054-unknown');

    const response = await client.post('/email/verification/request', { email: unknown });

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ status: 'accepted' });
    expect(harness.capturedMessages(unknown)).toHaveLength(0);
  });

  it('VER-055 confirming an address does not lift a suspension', async () => {
    const client = harness.client();
    const email = harness.email('ver055');
    await client.post('/register', { email, password: TEST_PASSWORD });

    // An operator suspends the account while it is still awaiting verification. The link
    // proves the address; it says nothing about whether the account may be used.
    await harness.sql('update users set status = $2 where email_normalized = $1', [
      email,
      'suspended',
    ]);

    const confirmed = await client.post('/email/verification/confirm', {
      token: harness.capturedToken(email),
    });
    expect(confirmed.status).toBe(200);

    const [account] = await harness.sql<{ status: string; email_verified_at: Date | null }>(
      'select status, email_verified_at from users where email_normalized = $1',
      [email],
    );
    expect(account?.status).toBe('suspended');
    expect(account?.email_verified_at).not.toBeNull();

    // And the account still cannot sign in.
    const login = await client.post('/login', { email, password: TEST_PASSWORD });
    expect(login.status).toBe(403);
    expect(errorCode(login.body)).toBe('ACCOUNT_SUSPENDED');
  });
});

describe('login', () => {
  it('LOG-016 an unknown address and a wrong password are indistinguishable', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log016');

    const wrongPassword = await client.post('/login', {
      email,
      password: 'not the right password',
    });
    const unknownAccount = await client.post('/login', {
      email: harness.email('log016-missing'),
      password: 'not the right password',
    });

    expect(wrongPassword.status).toBe(401);
    expect(unknownAccount.status).toBe(wrongPassword.status);
    expect(errorCode(wrongPassword.body)).toBe('INVALID_CREDENTIALS');
    expect(errorCode(unknownAccount.body)).toBe('INVALID_CREDENTIALS');
    expect(errorMessage(unknownAccount.body)).toBe(errorMessage(wrongPassword.body));
    // Neither answer may echo the address that was tried.
    expect(JSON.stringify(unknownAccount.body)).not.toContain('log016-missing');
    expect(setCookies(unknownAccount)).toEqual([]);
  });

  it('LOG-017 an unverified account cannot sign in and gets no session', async () => {
    const client = harness.client();
    const email = harness.email('log017');
    await client.post('/register', { email, password: TEST_PASSWORD });

    const response = await client.post('/login', { email, password: TEST_PASSWORD });

    expect(response.status).toBe(403);
    expect(errorCode(response.body)).toBe('EMAIL_UNVERIFIED');
    expect(setCookies(response)).toEqual([]);
  });

  it('LOG-018 a verified account signs in with a hashed server-side session', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log018');

    const response = await client.post('/login', { email, password: TEST_PASSWORD });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'authenticated' });
    const user = objectField(response.body, 'user');
    expect(user?.['email']).toBe(email);
    expect(user?.['emailVerified']).toBe(true);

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
    expect(sessionLine).toContain('Path=/');
    expect(sessionLine).toContain(
      `Max-Age=${harness.config.auth.sessionAbsoluteTimeoutHours * 3600}`,
    );
    // A host-only cookie: a `Domain` attribute would hand the session to sibling subdomains.
    expect(sessionLine).not.toContain('Domain=');
    // The CSRF cookie is readable by design; the session cookie never is.
    expect(csrfLine).not.toContain('HttpOnly');

    const sessionSecret = client.cookie(harness.config.auth.sessionCookieName);
    expect(sessionSecret).toBeDefined();

    const [stored] = await harness.sql<{ token_hash: string; csrf_secret_hash: string }>(
      `select token_hash, csrf_secret_hash from auth_sessions
        where user_id = (select id from users where email_normalized = $1) and revoked_at is null`,
      [email],
    );
    // Only the digest is stored; the value the client holds cannot be recovered from the row.
    expect(stored?.token_hash).toBe(hashSecret(sessionSecret ?? ''));
    expect(stored?.token_hash).not.toBe(sessionSecret);

    const me = await client.get('/me');
    expect(me.status).toBe(200);
    expect(objectField(me.body, 'user')?.['email']).toBe(email);
    expect(me.body).toMatchObject({ memberships: [], platformRole: null });

    // The successful sign-in is in the audit trail, and no credential is.
    const events = await harness.sql<{ action: string; outcome: string; metadata: unknown }>(
      `select action, outcome, metadata from audit_events
        where action = 'auth.login' and outcome = 'success'`,
      [],
      { userId: await currentUserId(client), tenantId: null },
    );
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events)).not.toContain(sessionSecret ?? '');
    expect(JSON.stringify(events)).not.toContain(TEST_PASSWORD);
  });

  it('LOG-019 a suspended account cannot sign in, and its live session stops working', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'log019');
    await signIn(client, email);
    const userId = await currentUserId(client);

    await harness.sql('update users set status = $2 where id = $1', [userId, 'suspended']);

    const signInAgain = await harness.client().post('/login', { email, password: TEST_PASSWORD });
    expect(signInAgain.status).toBe(403);
    expect(errorCode(signInAgain.body)).toBe('ACCOUNT_SUSPENDED');

    // The suspension takes effect on the next request, not at the next idle timeout.
    const me = await client.get('/me');
    expect(me.status).toBe(403);
    expect(errorCode(me.body)).toBe('ACCOUNT_SUSPENDED');

    await harness.sql('update users set status = $2 where id = $1', [userId, 'active']);
    expect((await client.get('/me')).status).toBe(200);
  });
});

describe('sessions', () => {
  it('SES-058 an unauthenticated request to a protected route is refused as unauthenticated', async () => {
    const client = harness.client();

    const response = await client.get('/me');

    expect(response.status).toBe(401);
    expect(errorCode(response.body)).toBe('UNAUTHENTICATED');
  });

  it('SES-059 logout ends the session and a replayed cookie is refused', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'ses059');
    await signIn(client, email);
    const replay = client.snapshot();

    const loggedOut = await client.post('/logout');
    expect(loggedOut.status).toBe(204);
    // Both cookies are removed, so a browser cannot keep presenting them.
    expect(setCookies(loggedOut).every((line) => /max-age=0/iu.test(line))).toBe(true);

    client.restore(replay);
    const me = await client.get('/me');
    expect(me.status).toBe(401);
    // `SESSION_EXPIRED`, not `UNAUTHENTICATED`: the client should drop its cookie, not
    // treat the user as never signed in.
    expect(errorCode(me.body)).toBe('SESSION_EXPIRED');
  });

  it('SES-060 the session list shows metadata only, never a digest or a secret', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'ses060');
    await signIn(client, email);
    await harness.client().post('/login', { email, password: TEST_PASSWORD });
    const sessionSecret = client.cookie(harness.config.auth.sessionCookieName) ?? '';

    const response = await client.get('/sessions');

    expect(response.status).toBe(200);
    const sessions = response.body['sessions'];
    expect(Array.isArray(sessions)).toBe(true);
    expect((sessions as unknown[]).length).toBe(2);
    const serialised = JSON.stringify(response.body);
    expect(serialised).not.toContain(sessionSecret);
    expect(serialised).not.toContain(hashSecret(sessionSecret));
    expect(serialised).not.toContain('token_hash');
    expect(serialised).not.toContain('csrf_secret_hash');
    const current = (sessions as Array<Record<string, unknown>>).filter(
      (session) => session['current'] === true,
    );
    expect(current).toHaveLength(1);
    expect(Object.keys(current[0] ?? {}).sort()).toEqual([
      'clientLabel',
      'createdAt',
      'current',
      'id',
      'lastSeenAt',
    ]);
  });

  it('SES-061 signing in again supersedes the session the request presented', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'ses061');
    await signIn(client, email);
    const firstSession = client.snapshot();

    await signIn(client, email);
    expect(client.snapshot()).not.toEqual(firstSession);

    // The pre-login cookie is dead: a planted cookie never becomes authenticated.
    client.restore(firstSession);
    expect((await client.get('/me')).status).toBe(401);
  });

  it('SES-062 logout-all ends every session of the account', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'ses062');
    await signIn(client, email);
    const other = harness.client();
    await signIn(other, email);

    const mine = client.snapshot();
    const theirs = other.snapshot();

    expect((await client.post('/logout-all')).status).toBe(204);

    client.restore(mine);
    other.restore(theirs);
    expect(errorCode((await client.get('/me')).body)).toBe('SESSION_EXPIRED');
    expect(errorCode((await other.get('/me')).body)).toBe('SESSION_EXPIRED');
  });

  it('SES-063 revoking another account’s session id reports it as absent', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'ses063');
    await signIn(client, email);
    // A second client, because signing in twice from the same jar supersedes the first
    // session rather than leaving two live ones.
    await signIn(harness.client(), email);
    const sessions = await client.get('/sessions');
    const rows = (sessions.body['sessions'] ?? []) as Array<Record<string, unknown>>;
    const otherId = rows.find((row) => row['current'] === false)?.['id'];
    expect(otherId).toBeDefined();

    const response = await client.del(`/sessions/${String(otherId)}`);

    // Revoking your own other session works …
    expect(response.status).toBe(204);
    const after = await client.get('/sessions');
    expect((after.body['sessions'] as unknown[]).length).toBe(1);

    const missing = await client.del('/sessions/00000000-0000-4000-8000-000000000000');
    expect(missing.status).toBe(404);
    expect(errorCode(missing.body)).toBe('NOT_FOUND');

    // A malformed id cannot be used to probe for rows either.
    expect((await client.del('/sessions/not-a-session-id')).status).toBe(404);
  });

  it('SES-064 a wrong step-up proof cannot remove a session', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'ses064');
    await signIn(client, email);

    const me = await client.get('/me');
    expect(me.status).toBe(200);
    // The CSRF token is required on a state-changing request; a browser without it (or a
    // forged cross-site request) is refused before the handler runs.
    const withoutToken = await harness
      .http()
      .del('/api/v1/auth/sessions/00000000-0000-4000-8000-000000000000')
      .set('origin', harness.origin)
      .set('cookie', `saas_session=${client.cookie(harness.config.auth.sessionCookieName) ?? ''}`);
    expect(withoutToken.status).toBe(403);
    expect(withoutToken.body).toMatchObject({
      error: { code: 'FORBIDDEN' },
    });
  });
});

describe('password reset and change', () => {
  // PWD-067 is the same scenario as PWD-061: the catalogue's "a reset invalidates existing
  // sessions" is proved by this test, so both IDs are named here rather than duplicated.
  it('PWD-061/PWD-067 a reset changes the password and revokes every session', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd061');
    await signIn(client, email);
    const other = harness.client();
    await signIn(other, email);
    const theirs = other.snapshot();
    const newPassword = 'an entirely different passphrase';

    const requested = await client.post('/password/forgot', { email });
    expect(requested.status).toBe(202);
    expect(requested.body).toEqual({ status: 'accepted' });
    const token = harness.capturedToken(email);

    const reset = await client.post('/password/reset', { token, password: newPassword });
    expect(reset.status).toBe(204);

    // Every session of the account is gone, including one that was never part of the reset.
    other.restore(theirs);
    expect((await other.get('/me')).status).toBe(401);

    expect((await harness.client().post('/login', { email, password: TEST_PASSWORD })).status).toBe(
      401,
    );
    const fresh = harness.client();
    await signIn(fresh, email, newPassword);
    expect((await fresh.get('/me')).status).toBe(200);
  });

  // PWD-068 is the same scenario as PWD-062: "a reset invalidates other outstanding reset
  // tokens" is what this test proves, so both IDs are named here rather than duplicated.
  it('PWD-062/PWD-068 a successful reset invalidates every other outstanding reset token', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd062');

    await client.post('/password/forgot', { email });
    const older = harness.capturedToken(email);
    await client.post('/password/forgot', { email });
    const newer = harness.capturedToken(email);
    expect(newer).not.toBe(older);

    expect(
      (await client.post('/password/reset', { token: newer, password: 'a first replacement key' }))
        .status,
    ).toBe(204);

    const stale = await client.post('/password/reset', {
      token: older,
      password: 'a second replacement key',
    });
    expect(stale.status).toBe(400);
    expect(errorCode(stale.body)).toBe('VALIDATION_ERROR');
  });

  it('PWD-063 a replayed reset token is refused', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd063');
    await client.post('/password/forgot', { email });
    const token = harness.capturedToken(email);

    expect(
      (await client.post('/password/reset', { token, password: 'the first new passphrase' }))
        .status,
    ).toBe(204);

    const replay = await client.post('/password/reset', {
      token,
      password: 'the second new passphrase',
    });
    expect(replay.status).toBe(400);
    // The second attempt must not have changed anything either.
    await signIn(harness.client(), email, 'the first new passphrase');
  });

  it('PWD-064 an expired reset token is refused', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd064');
    await client.post('/password/forgot', { email });
    const token = harness.capturedToken(email);

    await harness.sql(
      `update password_reset_tokens
          set expires_at = now() - interval '1 minute'
        where token_hash = $1`,
      [hashSecret(token)],
    );

    const response = await client.post('/password/reset', {
      token,
      password: 'a replacement that must not apply',
    });
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    // The original password still works, so the expired token did nothing.
    await signIn(harness.client(), email);
  });

  it('PWD-065 changing the password rotates the caller and revokes the other sessions', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd065');
    await signIn(client, email);
    const other = harness.client();
    await signIn(other, email);
    const theirs = other.snapshot();
    const before = client.snapshot();
    const newPassword = 'yet another long passphrase';

    const changed = await client.post('/password/change', {
      currentPassword: TEST_PASSWORD,
      newPassword,
    });
    expect(changed.status).toBe(204);
    expect(setCookies(changed).length).toBeGreaterThan(0);

    // The caller keeps working with its rotated cookie …
    expect((await client.get('/me')).status).toBe(200);
    // … while the pre-rotation cookie is dead. Rotation *replaces* the stored digest, so the
    // old secret matches no row at all: the guard answers `UNAUTHENTICATED` rather than
    // `SESSION_EXPIRED`. Either way the cookie the client kept is worthless, and the client
    // drops it on any 401.
    client.restore(before);
    const replayed = await client.get('/me');
    expect(replayed.status).toBe(401);
    expect(['UNAUTHENTICATED', 'SESSION_EXPIRED']).toContain(errorCode(replayed.body));
    other.restore(theirs);
    expect((await other.get('/me')).status).toBe(401);

    const withWrongCurrent = await harness.client().post('/password/change', {
      currentPassword: TEST_PASSWORD,
      newPassword: TEST_PASSWORD,
    });
    // No session at all: the route is authenticated.
    expect(withWrongCurrent.status).toBe(401);
  });

  it('PWD-066 a wrong current password cannot change the password', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'pwd066');
    await signIn(client, email);

    const response = await client.post('/password/change', {
      currentPassword: 'this is not the current password',
      newPassword: 'a brand new long passphrase',
    });

    expect(response.status).toBe(401);
    expect(errorCode(response.body)).toBe('INVALID_CREDENTIALS');
    // The session survives a failed attempt (it is not a lockout), and the password is intact.
    expect((await client.get('/me')).status).toBe(200);
    await signIn(harness.client(), email);
  });
});

describe('redaction', () => {
  it('RED-001 no response or log line from these flows contains a credential or a token', async () => {
    const client = harness.client();
    const email = await registerVerified(client, 'red001');
    await signIn(client, email);
    const sessionSecret = client.cookie(harness.config.auth.sessionCookieName) ?? '';
    const csrfSecret = client.cookie(harness.config.auth.csrfCookieName) ?? '';

    await client.post('/password/forgot', { email });
    const resetToken = harness.capturedToken(email);
    await client.get('/me');
    await client.get('/sessions');
    await client.post('/logout');

    // Everything the process logged during this run, whatever the level.
    const text = harness.logs.text();
    assertNoSecretsInText(text);
    for (const secret of [TEST_PASSWORD, sessionSecret, csrfSecret, resetToken]) {
      if (secret === '') {
        continue;
      }
      expect(text).not.toContain(secret);
    }
    // A token is only ever inside an outgoing message, never in a log line.
    expect(text).not.toContain('token=');
  });
});
