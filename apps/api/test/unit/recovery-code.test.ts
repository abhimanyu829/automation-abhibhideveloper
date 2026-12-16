import { describe, expect, it } from 'vitest';
import { generateRecoveryCode, hashSecret, normaliseRecoveryCode } from '../../src/auth/secret';

/**
 * Recovery codes (MFA-081…MFA-084).
 *
 * A recovery code is the way back in when the authenticator is gone, which makes it a
 * password-equivalent: it is shown once, stored only as a digest, and consumed by a guarded
 * `UPDATE`. These assertions cover the shape a user has to be able to type and the property
 * that the stored value cannot be replayed from a database dump.
 */

describe('recovery code format', () => {
  it('MFA-081 codes are grouped in threes of four from an unambiguous alphabet', () => {
    const codes = Array.from({ length: 50 }, () => generateRecoveryCode().secret);

    for (const code of codes) {
      expect(code).toMatch(/^[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/u);
      // i, l, o and u are excluded: a code that can be misread when copied by hand turns a
      // recovery attempt into a lockout.
      expect(code).not.toMatch(/[ilou]/u);
    }
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('MFA-082 typing a code with different case, spaces or no dashes reaches the same digest', () => {
    const code = generateRecoveryCode();

    const asTyped = code.secret.toUpperCase().replace(/-/gu, ' ');
    const withoutSeparators = code.secret.replace(/-/gu, '');

    expect(normaliseRecoveryCode(asTyped)).toBe(normaliseRecoveryCode(withoutSeparators));
    expect(hashSecret(normaliseRecoveryCode(asTyped))).toBe(code.hash);
  });

  it('MFA-083 the stored value is a digest, and two codes never share one', () => {
    const first = generateRecoveryCode();
    const second = generateRecoveryCode();

    expect(first.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.hash).not.toContain(first.secret);
    expect(first.hash).not.toBe(second.hash);
    expect(first.secret).not.toBe(second.secret);
    // Formatting characters never reach the digest, so a code cannot be stored two ways.
    expect(first.hash).toBe(hashSecret(normaliseRecoveryCode(first.secret)));
  });

  it('MFA-084 a code that was never issued does not match an issued digest', () => {
    const issued = generateRecoveryCode();
    const attackerGuess = hashSecret(normaliseRecoveryCode('0000-0000-0000'));

    expect(attackerGuess).not.toBe(issued.hash);
  });
});
