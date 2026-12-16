import { describe, expect, it } from 'vitest';
import {
  describeClient,
  digestsEqual,
  generateRecoveryCode,
  generateSecret,
  hashSecret,
  normaliseEmail,
  normaliseRecoveryCode,
} from '../../src/auth/secret';

/**
 * One-time secrets and their stored digests (SES-036, VER-051, PWD-061, INV-135, MFA-084).
 *
 * The property under test is the same everywhere: what the client receives is not what the
 * database keeps, so a database read cannot be turned into an authenticated request.
 */
describe('one-time secrets (P4-SEC)', () => {
  it('P4-SEC-010 hands out 256 bits and stores only a SHA-256 digest', () => {
    const generated = generateSecret();

    // base64url of 32 bytes is 43 characters, unpadded.
    expect(generated.secret).toHaveLength(43);
    expect(generated.secret).toMatch(/^[A-Za-z0-9_-]+$/u);
    expect(generated.hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(generated.hash).not.toContain(generated.secret);
    expect(generated.hash).toBe(hashSecret(generated.secret));
  });

  it('P4-SEC-011 every generated secret is distinct', () => {
    const secrets = new Set(Array.from({ length: 200 }, () => generateSecret().secret));
    expect(secrets.size).toBe(200);
  });

  it('P4-SEC-012 digest comparison is length-safe and rejects mismatches', () => {
    const secret = generateSecret();

    expect(digestsEqual(secret.hash, secret.hash)).toBe(true);
    expect(digestsEqual(secret.hash, hashSecret('other'))).toBe(false);
    expect(digestsEqual(secret.hash, secret.hash.slice(0, 32))).toBe(false);
    expect(digestsEqual('', '')).toBe(false);
  });

  it('P4-SEC-013 recovery codes are grouped, unambiguous and stored as a normalised digest', () => {
    const code = generateRecoveryCode();

    expect(code.secret).toMatch(/^[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/u);
    // Crockford-style alphabet: no i, l, o or u, so a code cannot be misread when typed.
    expect(code.secret).not.toMatch(/[ilou]/u);
    // Reformatting and case must not change the stored identity of the code.
    const typedDifferently = code.secret.toUpperCase().replace(/-/gu, ' ');
    expect(hashSecret(normaliseRecoveryCode(typedDifferently))).toBe(code.hash);
  });

  it('P4-SEC-014 recovery codes are unique across a realistic batch', () => {
    const codes = new Set(Array.from({ length: 500 }, () => generateRecoveryCode().secret));
    expect(codes.size).toBe(500);
  });

  it('P4-SEC-015 email normalisation is deterministic and trims both ends', () => {
    expect(normaliseEmail('  Person@Example.COM ')).toBe('person@example.com');
    expect(normaliseEmail('person@example.com')).toBe('person@example.com');
    // Two spellings of one address must not become two identities.
    expect(normaliseEmail('PERSON@example.com')).toBe(normaliseEmail('person@example.com '));
  });

  it('P4-SEC-016 the client label is coarse and never echoes the raw user agent', () => {
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

    expect(describeClient(ua)).toBe('Chrome 131 on Windows');
    expect(describeClient(ua)).not.toContain('Mozilla');
    expect(describeClient(undefined)).toBeNull();
    expect(describeClient('   ')).toBeNull();
    // An unrecognised agent still yields a bounded, safe label.
    expect(describeClient('something-odd')).toBe('Unknown browser on Unknown platform');
  });
});
