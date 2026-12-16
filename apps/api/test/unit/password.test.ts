import { describe, expect, it } from 'vitest';
import { PasswordService } from '../../src/auth/password.service';

/**
 * Password hashing behaviour (REG-008, REG-009, PWD-073, LOG-031).
 *
 * These assertions are about observable properties, not internals: the stored value is a
 * PHC string, the plaintext never appears in it, verification is the only way back, and
 * the parameters meet the documented baseline.
 */
function service(): PasswordService {
  return new PasswordService();
}

describe('password hashing (P4-SEC)', () => {
  it('P4-SEC-001 stores an Argon2id PHC string, never the password', async () => {
    const password = 'correct horse battery staple';
    const stored = await service().hash(password);

    expect(stored.startsWith('$argon2id$')).toBe(true);
    expect(stored).not.toContain(password);
    // A hash is a PHC string with algorithm, version, parameters, salt and digest.
    expect(stored.split('$')).toHaveLength(6);
  });

  it('P4-SEC-002 uses at least the documented OWASP baseline parameters', async () => {
    const stored = await service().hash('another long password value');
    const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/u.exec(stored);

    expect(match).not.toBeNull();
    const [, memoryKiB, iterations, parallelism] = match as RegExpExecArray;
    expect(Number(memoryKiB)).toBeGreaterThanOrEqual(19_456);
    expect(Number(iterations)).toBeGreaterThanOrEqual(2);
    expect(Number(parallelism)).toBeGreaterThanOrEqual(1);
  });

  it('P4-SEC-003 the same password hashes differently every time (unique salt)', async () => {
    const first = await service().hash('repeated password value');
    const second = await service().hash('repeated password value');

    expect(first).not.toBe(second);
  });

  it('P4-SEC-004 verifies only the matching password', async () => {
    const hashing = service();
    const stored = await hashing.hash('the original password');

    expect(await hashing.verify(stored, 'the original password')).toBe(true);
    expect(await hashing.verify(stored, 'the original passwor')).toBe(false);
    expect(await hashing.verify(stored, 'the original passwords')).toBe(false);
    expect(await hashing.verify(stored, '')).toBe(false);
  });

  it('P4-SEC-005 a corrupted or foreign hash fails closed instead of throwing', async () => {
    const hashing = service();

    for (const broken of ['', 'not-a-hash', '$argon2id$v=19$m=1,t=1,p=1$c2FsdA', '$2b$10$abcdef']) {
      await expect(hashing.verify(broken, 'any password value')).resolves.toBe(false);
    }
  });

  it('P4-SEC-006 refuses to hash an empty password rather than storing a usable empty hash', async () => {
    await expect(service().hash('')).rejects.toThrow(/empty password/u);
  });

  it('P4-SEC-007 the dummy verification always fails but costs a real hash', async () => {
    // LOG-031: an unknown account must not be cheaper to probe than a known one.
    await expect(service().verifyAgainstDummy('any password value')).resolves.toBe(false);
  });

  it('P4-SEC-008 detects hashes below the current baseline without parsing user input', async () => {
    const hashing = service();
    const current = await hashing.hash('baseline password value');
    const weaker = '$argon2id$v=19$m=4096,t=1,p=1$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA';

    expect(hashing.needsRehash(current)).toBe(false);
    expect(hashing.needsRehash(weaker)).toBe(true);
    expect(hashing.needsRehash('garbage')).toBe(true);
  });
});
