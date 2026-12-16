import { Injectable } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';

/**
 * Password hashing.
 *
 * Argon2id with the OWASP baseline profile (19 MiB, t=2, p=1) through `@node-rs/argon2`,
 * a maintained binding with prebuilt binaries — no compilation on install and no
 * hand-written cryptography. The PHC string it produces carries its own parameters, so
 * raising cost later stays compatible with existing hashes: `verify` reads the
 * parameters from the hash instead of assuming the current ones.
 *
 * Two behaviours matter for security and are deliberately explicit:
 *
 *  - `verify` never throws. A malformed hash, an unsupported algorithm or a corrupt
 *    PHC string returns `false` — a login attempt must fail closed, not 500.
 *  - `verifyAgainstDummy` exists so that "no such user" costs the same as "wrong
 *    password". Skipping hashing for unknown accounts is the classic timing oracle
 *    that turns login into an account-enumeration endpoint (LOG-031).
 */
@Injectable()
export class PasswordService {
  /** Name recorded alongside the hash, so a future algorithm change is detectable. */
  static readonly ALGORITHM_NAME = 'argon2id';

  private readonly parameters = {
    algorithm: Algorithm.Argon2id,
    memoryCost: 19_456,
    timeCost: 2,
    parallelism: 1,
    outputLen: 32,
  } as const;

  /**
   * A hash of a fixed, non-secret string, used only to spend the same CPU time when no
   * user matched. Computed lazily, once, so the cost is paid outside the first request.
   */
  private dummyHash: string | null = null;

  /** Hashes a password. The plaintext is never stored, logged or returned. */
  async hash(password: string): Promise<string> {
    // A caller that bypasses validation must not be able to slip an empty password in.
    if (password.length === 0) {
      throw new Error('refusing to hash an empty password');
    }
    return hash(password, this.parameters);
  }

  /** Verifies a password against a stored PHC string. Never throws. */
  async verify(storedHash: string, password: string): Promise<boolean> {
    if (storedHash.length === 0 || password.length === 0) {
      return false;
    }
    try {
      return await verify(storedHash, password, {
        algorithm: Algorithm.Argon2id,
        memoryCost: this.parameters.memoryCost,
        timeCost: this.parameters.timeCost,
        parallelism: this.parameters.parallelism,
        outputLen: this.parameters.outputLen,
      });
    } catch {
      // A hash we cannot parse is a broken record, not a valid credential.
      return false;
    }
  }

  /**
   * Spends the same work as a real verification, for the "user does not exist" path.
   *
   * Always returns false; the return value exists so callers cannot forget the call.
   */
  async verifyAgainstDummy(password: string): Promise<false> {
    this.dummyHash ??= await hash('dummy-password-for-timing-only', this.parameters);
    await this.verify(this.dummyHash, password);
    return false;
  }

  /**
   * True when a stored hash's parameters are below the current baseline.
   *
   * Used by the account-security path to decide whether to re-hash at login. It is a
   * cheap string check, never a guess about the algorithm's internals.
   */
  needsRehash(storedHash: string): boolean {
    const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/u.exec(storedHash);
    if (match === null) {
      return true;
    }
    const [, memory, iterations, parallelism] = match;
    // The PHC string records memory in KiB and this baseline is expressed in KiB too.
    return (
      Number(memory) !== this.parameters.memoryCost ||
      Number(iterations) !== this.parameters.timeCost ||
      Number(parallelism) !== this.parameters.parallelism
    );
  }
}
