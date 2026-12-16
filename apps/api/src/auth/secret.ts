import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Opaque secrets and their stored hashes.
 *
 * Every one-time value the platform hands out — session secrets, session CSRF secrets,
 * email-verification tokens, password-reset tokens, invitation tokens, MFA recovery
 * codes — follows one rule: a high-entropy random value is given to the client, and
 * only its SHA-256 is stored. A database dump therefore yields nothing replayable.
 *
 * Why SHA-256 and not Argon2 here: these are 256-bit random values, not human-chosen
 * passwords. There is no dictionary to attack and no guessing advantage, so a fast
 * one-way hash is the correct choice; using a slow KDF would only cost latency on
 * every request (session validation happens on each one).
 */

/** Bytes of randomness behind a one-time secret. 32 bytes = 256 bits. */
const DEFAULT_SECRET_BYTES = 32;

/** Entropy for a recovery code, before formatting. One byte yields one character. */
const RECOVERY_CODE_BYTES = 12;

export interface GeneratedSecret {
  /** The value handed to the client. Never stored, never logged. */
  readonly secret: string;
  /** SHA-256 of the value, hex encoded. This is what goes in the database. */
  readonly hash: string;
}

/** URL-safe and copy-paste friendly: base64url, no padding. */
export function generateSecret(byteLength: number = DEFAULT_SECRET_BYTES): GeneratedSecret {
  const secret = randomBytes(byteLength).toString('base64url');
  return { secret, hash: hashSecret(secret) };
}

/** SHA-256, hex. Deterministic, so it can be looked up by index. */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

/**
 * Constant-time comparison of two hex digests.
 *
 * Used when a value's hash is already known. Lives here so no caller is tempted to
 * write `===` on a secret, which leaks length and prefix through timing.
 */
export function digestsEqual(left: string, right: string): boolean {
  if (left.length !== right.length || left.length === 0) {
    return false;
  }
  return timingSafeEqual(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

/**
 * A recovery code in `xxxx-xxxx-xxxx` form.
 *
 * Built from lowercase base32 (Crockford-style alphabet without easily confused
 * characters), which gives ~50 bits — comfortably beyond guessing inside a rate limit
 * that also caps attempts. The hash is what is stored and compared.
 */
export function generateRecoveryCode(): GeneratedSecret {
  const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
  const bytes = randomBytes(RECOVERY_CODE_BYTES);
  let code = '';
  for (const byte of bytes) {
    code += alphabet[byte % alphabet.length];
  }
  const grouped = [code.slice(0, 4), code.slice(4, 8), code.slice(8, 12)].join('-');
  return { secret: grouped, hash: hashSecret(normaliseRecoveryCode(grouped)) };
}

/** Recovery codes are typed by humans, so formatting and case are normalised first. */
export function normaliseRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[^0-9a-z]/gu, '');
}

/** Normalises an email into the deterministic identity key used by the database. */
export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** A safe, comparable label for a user agent. Never the raw header. */
export function describeClient(userAgent: string | undefined): string | null {
  if (userAgent === undefined || userAgent.trim() === '') {
    return null;
  }
  const ua = userAgent.trim();
  const browser = /firefox\/(\d+)/iu.exec(ua)?.[1]
    ? `Firefox ${/firefox\/(\d+)/iu.exec(ua)?.[1]}`
    : /edg\/(\d+)/iu.exec(ua)?.[1]
      ? `Edge ${/edg\/(\d+)/iu.exec(ua)?.[1]}`
      : /chrome\/(\d+)/iu.exec(ua)?.[1]
        ? `Chrome ${/chrome\/(\d+)/iu.exec(ua)?.[1]}`
        : /safari\/(\d+)/iu.exec(ua)?.[1]
          ? 'Safari'
          : 'Unknown browser';
  const platform = /windows/iu.test(ua)
    ? 'Windows'
    : /mac os x/iu.test(ua)
      ? 'macOS'
      : /android/iu.test(ua)
        ? 'Android'
        : /iphone|ipad/iu.test(ua)
          ? 'iOS'
          : /linux/iu.test(ua)
            ? 'Linux'
            : 'Unknown platform';
  return `${browser} on ${platform}`;
}
