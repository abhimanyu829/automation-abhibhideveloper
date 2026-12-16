import { describe, expect, it } from 'vitest';
import { MfaSecretService } from '../../src/auth/mfa-secret.service';
import { parseEnvironment } from '../../src/config/parse-env';
import { MINIMAL_ENV, envWith } from '../helpers/config-fixture';

/**
 * TOTP seed protection at rest (MFA-079, MFA-080).
 *
 * The seed is the account's long-lived credential, so these assertions are about what a
 * database reader can and cannot do: no plaintext, no cross-purpose replay, no silent
 * degradation to "no MFA" when a record is damaged.
 */
const KEY_A = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const KEY_B = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

function service(overrides: Record<string, string> = {}): MfaSecretService {
  return new MfaSecretService(
    parseEnvironment({ ...MINIMAL_ENV, AUTH_MFA_ENCRYPTION_KEY: KEY_A, ...overrides }),
  );
}

describe('MFA seed encryption (P4-SEC)', () => {
  it('P4-SEC-020 round-trips a seed without storing it in the clear', () => {
    const mfa = service();
    const seed = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

    const sealed = mfa.seal(seed);

    expect(sealed.ciphertext.toString('utf8')).not.toContain(seed);
    expect(sealed.ciphertext.toString('hex')).not.toContain(Buffer.from(seed).toString('hex'));
    expect(sealed.nonce).toHaveLength(12);
    expect(sealed.authTag).toHaveLength(16);
    expect(sealed.keyId).toBe('v1');
    expect(mfa.open(sealed)).toBe(seed);
  });

  it('P4-SEC-021 uses a fresh nonce per seal, so identical seeds differ on disk', () => {
    const mfa = service();
    const seed = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

    const first = mfa.seal(seed);
    const second = mfa.seal(seed);

    expect(first.nonce.equals(second.nonce)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
  });

  it('P4-SEC-022 a tampered ciphertext, nonce or tag is rejected, not silently accepted', () => {
    const mfa = service();
    const sealed = mfa.seal('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP');
    const flipFirstByte = (buffer: Buffer): Buffer => {
      const copy = Buffer.from(buffer);
      copy.writeUInt8(copy.readUInt8(0) ^ 0xff, 0);
      return copy;
    };

    expect(() => mfa.open({ ...sealed, ciphertext: flipFirstByte(sealed.ciphertext) })).toThrow();
    expect(() => mfa.open({ ...sealed, authTag: flipFirstByte(sealed.authTag) })).toThrow();
    expect(() => mfa.open({ ...sealed, nonce: flipFirstByte(sealed.nonce) })).toThrow();
  });

  it('P4-SEC-023 a seed sealed under another key cannot be opened with this one', () => {
    const sealedElsewhere = service({ AUTH_MFA_ENCRYPTION_KEY: KEY_B }).seal(
      'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP',
    );

    // Either the key id or the key itself must fail; both are refusals, never a wrong seed.
    expect(() => service().open(sealedElsewhere)).toThrow();
  });

  it('P4-SEC-024 an incomplete record throws instead of returning an empty seed', () => {
    const mfa = service();
    const sealed = mfa.seal('JBSWY3DPEHPK3PXP');

    expect(() => mfa.open({ ...sealed, ciphertext: undefined })).toThrow(/incomplete/u);
    expect(() => mfa.open({ ...sealed, keyId: 'v2' })).toThrow(/key id/u);
  });

  it('P4-SEC-025 refuses to start with a key that does not decode to 32 bytes', () => {
    // The validator rejects this earlier; the service must not become the weak link.
    const shortKey = 'abcdef';
    expect(() => service({ AUTH_MFA_ENCRYPTION_KEY: shortKey })).toThrow();
  });

  it('P4-SEC-026 the configured key id is recorded so a rotation can be staged', () => {
    const sealed = service({ AUTH_MFA_ENCRYPTION_KEY_ID: 'v7' }).seal('JBSWY3DPEHPK3PXP');
    expect(sealed.keyId).toBe('v7');
  });
});

describe('MFA configuration surface', () => {
  it('P4-SEC-027 a missing encryption key is a startup failure, not a silent default', () => {
    expect(() =>
      parseEnvironment(envWith({ AUTH_MFA_ENCRYPTION_KEY: undefined }, MINIMAL_ENV)),
    ).toThrow(/AUTH_MFA_ENCRYPTION_KEY/u);
  });

  it('P4-SEC-028 a key of the wrong length is rejected by name, without echoing the value', () => {
    const tooshort = 'abc123';
    let message = '';
    try {
      parseEnvironment({ ...MINIMAL_ENV, AUTH_MFA_ENCRYPTION_KEY: tooshort });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('AUTH_MFA_ENCRYPTION_KEY');
    expect(message).not.toContain(tooshort);
  });
});
