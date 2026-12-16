import { INVITATION_TOKEN_PATTERN } from '@saas/contracts';
import { generateSecret, hashSecret } from '../auth/secret';

/**
 * Invitation tokens: how one is minted, stored, looked up and put in a link.
 *
 * An invitation token is a one-time bearer grant, so it follows exactly the rule the rest
 * of the platform follows for one-time values (see `auth/secret.ts`): 32 bytes of
 * randomness are handed to the recipient, and only the SHA-256 of the value is written to
 * `invitations.token_hash`. `generateSecret`/`hashSecret` are reused rather than
 * re-implemented, so "a token's stored form" has one definition and email verification,
 * password reset, sessions and invitations cannot drift apart.
 *
 * Two consequences worth stating, because both are load-bearing:
 *
 *  - The plaintext exists for the duration of one request: it is put into a mail body and
 *    then dropped. It is never logged, never returned by an API, and never stored.
 *  - Because the stored form is a hash, an invitation can only be looked up by hashing the
 *    presented token. There is no way to enumerate invitations from a partial token, and
 *    a token that matches no row is indistinguishable from one that is merely malformed.
 */

/**
 * How long an invitation stays usable, in minutes.
 *
 * A week: long enough that somebody on holiday can still act on it, short enough that an
 * invitation left in an old mailbox stops being a live grant. `expires_at` is written at
 * issue time and reissued on every resend, so this is an upper bound a reader can see in
 * the row rather than a policy buried in a mail template.
 */
export const INVITATION_TTL_MINUTES = 7 * 24 * 60;

/** A freshly minted token: the value to send, the value to store, and when it dies. */
export interface IssuedInvitationToken {
  /** The bearer value. Goes into the mail body and nowhere else. */
  readonly secret: string;
  /** SHA-256, hex. What `invitations.token_hash` holds. */
  readonly hash: string;
  /** `now + INVITATION_TTL_MINUTES`. */
  readonly expiresAt: Date;
}

/** Mints a token and its stored form. */
export function issueInvitationToken(now: Date = new Date()): IssuedInvitationToken {
  const { secret, hash } = generateSecret();
  return {
    secret,
    hash,
    expiresAt: new Date(now.getTime() + INVITATION_TTL_MINUTES * 60_000),
  };
}

/** The stored form of a presented token. Deterministic, so it can be looked up by index. */
export function invitationTokenHash(token: string): string {
  return hashSecret(token);
}

/**
 * True when a value could be a token this service issued.
 *
 * Checked before any statement runs: a token of the wrong shape cannot match a row, so
 * spending a round trip on it would only turn a client mistake into load. The check is on
 * the *presented* value, never on the stored hash.
 */
export function isInvitationTokenShaped(value: string): boolean {
  return INVITATION_TOKEN_PATTERN.test(value);
}

/**
 * The absolute link an invitation mail carries.
 *
 * The origin comes from validated configuration (`AUTH_EMAIL_LINK_BASE_URL`) and never
 * from the request, so an invitation cannot be turned into an open redirect: the only
 * variable part of the URL is the token, and that is appended after the path.
 */
export function invitationAcceptLink(baseUrl: string, token: string): string {
  const base = baseUrl.replace(/\/+$/u, '');
  return `${base}/invitations/accept?token=${encodeURIComponent(token)}`;
}
