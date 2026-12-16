import { generateSync } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  TEST_PASSWORD,
  createAuthHarness,
  currentUserId,
  errorCode,
  objectField,
  setCookies,
  stringField,
  type AuthClient,
  type AuthHarness,
} from '../helpers/auth-harness';

/**
 * Second-factor enrolment and challenge over HTTP (MFA-085…MFA-092).
 *
 * The account used here is created, verified and enrolled inside this file, because MFA is a
 * stateful transition: "before enrolment", "challenge open" and "second factor proved" are
 * three different authorisation levels for the same account, and the tests walk through them
 * in order.
 *
 * Codes are generated from the seed the enrolment response handed out, which is the same
 * thing an authenticator app does; nothing here reads the seed back from the database,
 * because it is not stored in a recoverable form.
 */

let harness: AuthHarness;
const state: {
  email: string;
  seed: string;
  recoveryCodes: string[];
  userId: string;
} = { email: '', seed: '', recoveryCodes: [], userId: '' };

beforeAll(async () => {
  harness = await createAuthHarness();
}, 120_000);

afterAll(async () => {
  await harness.close();
});

/** The current six-digit code for the enrolled seed. */
function currentCode(): string {
  return generateSync({ secret: state.seed });
}

/** Signs in with the password, expecting the MFA challenge to be raised. */
async function challenge(client: AuthClient): Promise<void> {
  const response = await client.post('/login', { email: state.email, password: TEST_PASSWORD });
  expect(response.status).toBe(200);
  expect(stringField(response.body, 'status')).toBe('mfa_required');
}

describe('enrolment', () => {
  it('MFA-085 a fresh account can begin enrolment and gets the seed exactly once', async () => {
    const client = harness.client();
    state.email = harness.email('mfa085');
    expect(
      (await client.post('/register', { email: state.email, password: TEST_PASSWORD })).status,
    ).toBe(202);
    expect(
      (
        await client.post('/email/verification/confirm', {
          token: harness.capturedToken(state.email),
        })
      ).status,
    ).toBe(200);
    expect(
      (await client.post('/login', { email: state.email, password: TEST_PASSWORD })).status,
    ).toBe(200);
    state.userId = await currentUserId(client);

    const response = await client.post('/mfa/enrollment');

    expect(response.status).toBe(200);
    const uri = stringField(response.body, 'otpauthUri') ?? '';
    const manualEntryKey = stringField(response.body, 'manualEntryKey') ?? '';
    expect(uri.startsWith('otpauth://totp/')).toBe(true);
    expect(uri).toContain(`secret=${manualEntryKey}`);
    expect(uri).toContain(encodeURIComponent(harness.config.auth.totpIssuer));
    expect(manualEntryKey).toMatch(/^[A-Z2-7]+=*$/u);
    // Codes are minted on confirmation, not before: an unconfirmed enrolment must not leave
    // unused credentials in the user's hands.
    expect(response.body['recoveryCodes']).toEqual([]);
    state.seed = manualEntryKey;

    // Nothing about the seed is readable from the database, and MFA is not on yet.
    const [security] = await harness.sql<{
      mfa_enabled: boolean;
      totp_secret_ciphertext: Buffer | null;
    }>('select mfa_enabled, totp_secret_ciphertext from user_security where user_id = $1', [
      state.userId,
    ]);
    expect(security?.mfa_enabled).toBe(false);
    expect(security?.totp_secret_ciphertext ?? null).toBeNull();
  });

  it('MFA-086 a wrong code does not activate the second factor, a valid one does', async () => {
    const client = harness.client();
    await client.post('/login', { email: state.email, password: TEST_PASSWORD });
    const wrong = currentCode() === '000000' ? '111111' : '000000';

    const refused = await client.post('/mfa/enrollment/confirm', { code: wrong });
    expect(refused.status).toBe(400);
    expect(errorCode(refused.body)).toBe('MFA_INVALID');
    const [stillOff] = await harness.sql<{ mfa_enabled: boolean }>(
      'select mfa_enabled from user_security where user_id = $1',
      [state.userId],
    );
    expect(stillOff?.mfa_enabled).toBe(false);

    const confirmed = await client.post('/mfa/enrollment/confirm', { code: currentCode() });
    expect(confirmed.status).toBe(200);
    const codes = confirmed.body['recoveryCodes'];
    expect(Array.isArray(codes)).toBe(true);
    state.recoveryCodes = (codes as string[]).slice();
    expect(state.recoveryCodes).toHaveLength(10);
    for (const code of state.recoveryCodes) {
      expect(code).toMatch(/^[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/u);
    }
    // Ten distinct codes, none of which is a digest the user could be shown by mistake.
    expect(new Set(state.recoveryCodes).size).toBe(10);

    // Recovery codes are stored as digests only.
    const stored = await harness.sql<{ code_hash: string }>(
      'select code_hash from mfa_recovery_codes where user_id = $1 and consumed_at is null',
      [state.userId],
    );
    expect(stored).toHaveLength(10);
    for (const row of stored) {
      expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/u);
      expect(state.recoveryCodes).not.toContain(row.code_hash);
    }

    // The seed itself is sealed: the stored bytes are not the seed.
    const [security] = await harness.sql<{ totp_secret_ciphertext: Buffer | null }>(
      'select totp_secret_ciphertext from user_security where user_id = $1',
      [state.userId],
    );
    const ciphertext = security?.totp_secret_ciphertext;
    expect(ciphertext).not.toBeNull();
    expect((ciphertext ?? Buffer.alloc(0)).toString('utf8')).not.toContain(state.seed);

    // There is no pending enrolment left to confirm again.
    const again = await client.post('/mfa/enrollment/confirm', { code: currentCode() });
    expect(again.status).toBe(400);
    expect(errorCode(again.body)).toBe('MFA_INVALID');
  });

  it('MFA-092 an existing second factor cannot be replaced without a step-up proof', async () => {
    const client = harness.client();
    await challenge(client);

    // Layer one: a primary session is not allowed near the enrolment route at all.
    const fromChallenge = await client.post('/mfa/enrollment');
    expect(fromChallenge.status).toBe(403);
    expect(errorCode(fromChallenge.body)).toBe('MFA_REQUIRED');

    expect((await client.post('/mfa/verify', { code: currentCode() })).status).toBe(200);

    // Layer two: even fully authenticated, replacing the enrolled factor must go through
    // `disable`, which demands a step-up proof. Otherwise a hijacked session could quietly
    // swap the victim's authenticator for one the attacker controls.
    const response = await client.post('/mfa/enrollment');
    expect(response.status).toBe(400);
    expect(errorCode(response.body)).toBe('MFA_INVALID');
    expect(JSON.stringify(response.body)).not.toContain(state.seed);
    expect(harness.logs.text()).not.toContain(state.seed);
  });
});

describe('challenge', () => {
  it('MFA-087 a correct password stops at the challenge and the session cannot act', async () => {
    const client = harness.client();

    const login = await client.post('/login', { email: state.email, password: TEST_PASSWORD });

    expect(login.status).toBe(200);
    expect(login.body).toMatchObject({ status: 'mfa_required' });
    expect((objectField(login.body, 'user') ?? {})['mfaEnabled']).toBe(true);
    // The challenge session is real but restricted, so a cookie is issued.
    expect(setCookies(login)).not.toEqual([]);

    // A primary session is not an authorisation for any protected route …
    for (const path of ['/me', '/sessions']) {
      const refused = await client.get(path);
      expect(refused.status).toBe(403);
      expect(errorCode(refused.body)).toBe('MFA_REQUIRED');
    }
    // … except the two that must stay reachable while the challenge is open. `logout` is
    // checked last, because it ends the session this test needs.
    const guarded = await client.post('/mfa/recovery-codes/regenerate', {
      password: TEST_PASSWORD,
    });
    expect(guarded.status).toBe(403);
    expect(errorCode(guarded.body)).toBe('MFA_REQUIRED');
  });

  it('MFA-088 a TOTP code completes the challenge and rotates the session', async () => {
    const client = harness.client();
    await challenge(client);
    const primary = client.snapshot();

    const verified = await client.post('/mfa/verify', { code: currentCode() });

    expect(verified.status).toBe(200);
    expect(verified.body).toMatchObject({ status: 'authenticated' });
    expect(setCookies(verified)).not.toEqual([]);
    expect(client.snapshot()).not.toEqual(primary);

    // The pre-challenge cookie can no longer be used: the rotation replaced its digest.
    client.restore(primary);
    const replayed = await client.get('/me');
    expect(replayed.status).toBe(401);

    // A second challenge completed from a fresh login works, so the rotation is a rotation
    // and not a one-shot failure.
    await challenge(client);
    const second = await client.post('/mfa/verify', { code: currentCode() });
    expect(second.status).toBe(200);
    expect((await client.get('/me')).status).toBe(200);
  });

  it('MFA-089 a recovery code satisfies the challenge exactly once', async () => {
    const code = state.recoveryCodes[0];
    expect(code).toBeDefined();
    const client = harness.client();

    await challenge(client);
    const first = await client.post('/mfa/verify', { code: code ?? '' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: 'authenticated' });
    state.recoveryCodes = state.recoveryCodes.slice(1);

    // The same code cannot be replayed, even from a fresh challenge.
    const replayClient = harness.client();
    await challenge(replayClient);
    const replay = await replayClient.post('/mfa/verify', { code: code ?? '' });
    expect(replay.status).toBe(400);
    expect(errorCode(replay.body)).toBe('MFA_INVALID');

    const consumed = await harness.sql<{ consumed_at: Date | null }>(
      'select consumed_at from mfa_recovery_codes where user_id = $1 and consumed_at is not null',
      [state.userId],
    );
    expect(consumed.length).toBe(1);
  });

  it('MFA-091 a wrong code does not complete the challenge', async () => {
    const client = harness.client();
    await challenge(client);

    const wrong = currentCode() === '000000' ? '111111' : '000000';
    const refused = await client.post('/mfa/verify', { code: wrong });

    expect(refused.status).toBe(400);
    expect(errorCode(refused.body)).toBe('MFA_INVALID');
    // The session stays exactly where it was: still primary, still unable to act.
    expect((await client.get('/me')).status).toBe(403);
  });
});

describe('recovery codes', () => {
  it('MFA-090 regenerating the set replaces every previous code', async () => {
    const client = harness.client();
    await challenge(client);
    expect((await client.post('/mfa/verify', { code: currentCode() })).status).toBe(200);
    const stale = state.recoveryCodes[1] ?? '';

    const refused = await client.post('/mfa/recovery-codes/regenerate', {
      password: 'not the right password',
    });
    expect(refused.status).toBe(403);
    expect(errorCode(refused.body)).toBe('FORBIDDEN');

    const regenerated = await client.post('/mfa/recovery-codes/regenerate', {
      password: TEST_PASSWORD,
    });
    expect(regenerated.status).toBe(200);
    const codes = regenerated.body['recoveryCodes'];
    expect((codes as string[]).length).toBe(10);
    expect(codes as string[]).not.toContain(stale);
    state.recoveryCodes = codes as string[];

    // A code from the previous set is dead.
    const staleClient = harness.client();
    await challenge(staleClient);
    const rejected = await staleClient.post('/mfa/verify', { code: stale });
    expect(rejected.status).toBe(400);
    expect(errorCode(rejected.body)).toBe('MFA_INVALID');

    // … and a code from the new set works.
    const freshClient = harness.client();
    await challenge(freshClient);
    const accepted = await freshClient.post('/mfa/verify', {
      code: state.recoveryCodes[0] ?? '',
    });
    expect(accepted.status).toBe(200);
    state.recoveryCodes = state.recoveryCodes.slice(1);
  });
});

describe('disabling', () => {
  it('MFA-093 disabling the second factor requires a step-up proof', async () => {
    const client = harness.client();
    await challenge(client);
    expect((await client.post('/mfa/verify', { code: currentCode() })).status).toBe(200);

    const refused = await client.post('/mfa/disable', { password: 'not the right password' });
    expect(refused.status).toBe(403);
    expect(errorCode(refused.body)).toBe('FORBIDDEN');
    const [stillOn] = await harness.sql<{ mfa_enabled: boolean }>(
      'select mfa_enabled from user_security where user_id = $1',
      [state.userId],
    );
    expect(stillOn?.mfa_enabled).toBe(true);

    const disabled = await client.post('/mfa/disable', { password: TEST_PASSWORD });
    expect(disabled.status).toBe(204);

    // The seed and the recovery codes are gone with it, so the table's consistency rule
    // ("no seed while MFA is off") holds.
    const [security] = await harness.sql<{
      mfa_enabled: boolean;
      totp_secret_ciphertext: Buffer | null;
    }>('select mfa_enabled, totp_secret_ciphertext from user_security where user_id = $1', [
      state.userId,
    ]);
    expect(security?.mfa_enabled).toBe(false);
    expect(security?.totp_secret_ciphertext ?? null).toBeNull();
    const live = await harness.sql(
      'select code_hash from mfa_recovery_codes where user_id = $1 and consumed_at is null',
      [state.userId],
    );
    expect(live).toHaveLength(0);

    // Sign-in no longer raises a challenge.
    const login = await harness.client().post('/login', {
      email: state.email,
      password: TEST_PASSWORD,
    });
    expect(login.status).toBe(200);
    expect(login.body).toMatchObject({ status: 'authenticated' });
  });

  it('MFA-094 an account can re-enrol after disabling, and a challenge session can sign out', async () => {
    const client = harness.client();
    const login = await client.post('/login', { email: state.email, password: TEST_PASSWORD });
    expect(login.body).toMatchObject({ status: 'authenticated' });

    // Disabling is not a one-way door: enrolment starts again from scratch.
    const begun = await client.post('/mfa/enrollment');
    expect(begun.status).toBe(200);
    const seed = stringField(begun.body, 'manualEntryKey') ?? '';
    expect(seed).not.toBe(state.seed);
    state.seed = seed;
    const confirmed = await client.post('/mfa/enrollment/confirm', {
      code: generateSync({ secret: seed }),
    });
    expect(confirmed.status).toBe(200);

    // A challenge is raised again, and abandoning it must still be possible.
    const challenged = await client.post('/login', { email: state.email, password: TEST_PASSWORD });
    expect(challenged.body).toMatchObject({ status: 'mfa_required' });
    expect((await client.post('/logout')).status).toBe(204);
    expect((await client.get('/me')).status).toBe(401);
  });

  it('MFA-095 a current authenticator code is a sufficient step-up on its own', async () => {
    const client = harness.client();
    await challenge(client);
    expect((await client.post('/mfa/verify', { code: currentCode() })).status).toBe(200);

    // No password in the body: an account with no local password, or a user whose only
    // usable proof right now is the authenticator, must still be able to turn the factor off.
    const disabled = await client.post('/mfa/disable', { code: currentCode() });

    expect(disabled.status).toBe(204);
    const [security] = await harness.sql<{ mfa_enabled: boolean }>(
      'select mfa_enabled from user_security where user_id = $1',
      [state.userId],
    );
    expect(security?.mfa_enabled).toBe(false);

    // An empty step-up proof is rejected by the request contract before the handler runs.
    const empty = await client.post('/mfa/disable', {});
    expect(empty.status).toBe(400);
    expect(errorCode(empty.body)).toBe('VALIDATION_ERROR');
  });
});
