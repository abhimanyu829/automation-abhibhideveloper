import {
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { VENDOR_PROJECT_ROLES, type VendorProjectRole } from './activepieces.role-mapping';

/**
 * Embed-token construction: claims, RS256 signing, and verification.
 *
 * Verified against the shipped 0.95.0 code (`ee/managed-authn/lib/external-token-extractor.ts`):
 *  - the header must carry a `kid`, and a missing one is rejected before the signature is checked;
 *  - the signature algorithm is fixed to RS256 on the vendor side;
 *  - the payload fields that are read are `externalUserId`, `externalProjectId`, `firstName`,
 *    `lastName`, `role`, and — only for piece filtering — `version` + `pieceSet` (v4),
 *    `version` + `piecesFilterType`/`piecesTags` (v3), or a legacy `pieces` object;
 *  - `role` is resolved as a project-role *name* on the signing key's platform, defaulting to the
 *    platform's EDITOR role when the claim is absent;
 *  - a payload with no piece configuration at all falls through to `PiecesFilterType.NONE`, which is
 *    the vendor's own default for a token that carries no piece restriction.
 *
 * So we emit a payload with no piece-filtering claim at all: we do not manage piece sets (that is a
 * licensed capability we have not confirmed), and inventing a filter shape would be a claim about
 * vendor behaviour we cannot test. Registered claims we add (`iat`, `exp`, `jti`) are standard JWT
 * fields the vendor ignores — we rely on none of them being validated, and `exp` is present because
 * the SDK/server pair enforces expiry on its own side regardless.
 */

export const EMBED_TOKEN_ALGORITHM = 'RS256' as const;

/** Minutes, not hours: the SDK exchanges this for its own session token. */
export const DEFAULT_EMBED_TOKEN_TTL_SECONDS = 180;
export const MIN_EMBED_TOKEN_TTL_SECONDS = 30;
export const MAX_EMBED_TOKEN_TTL_SECONDS = 600;

/** RSA keys below this size are not accepted for signing. */
const MIN_RSA_MODULUS_BITS = 2048;

const MAX_NAME_LENGTH = 100;

export const EMBED_TOKEN_ERROR_CODES = [
  'EMBED_TOKEN_KEY_UNAVAILABLE',
  'EMBED_TOKEN_KEY_MALFORMED',
  'EMBED_TOKEN_SIGNING_FAILED',
  'EMBED_TOKEN_INVALID',
  'EMBED_TOKEN_EXPIRED',
  'EMBED_TOKEN_KID_MISMATCH',
  'EMBED_TOKEN_ALGORITHM_REFUSED',
  'EMBED_TOKEN_CLAIMS_INVALID',
] as const;

export type EmbedTokenErrorCode = (typeof EMBED_TOKEN_ERROR_CODES)[number];

export class EmbedTokenError extends Error {
  readonly code: EmbedTokenErrorCode;

  constructor(code: EmbedTokenErrorCode, message: string) {
    super(message);
    this.name = 'EmbedTokenError';
    this.code = code;
  }
}

export interface EmbedTokenClaims {
  readonly externalUserId: string;
  readonly externalProjectId: string;
  readonly role: VendorProjectRole;
  readonly firstName: string;
  readonly lastName: string;
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
}

export interface EmbedTokenClaimsInput {
  readonly externalUserId: string;
  readonly externalProjectId: string;
  readonly role: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly ttlSeconds?: number;
  /** Milliseconds since the epoch. Injectable so tests never depend on the clock. */
  readonly now?: number;
}

export interface SignedEmbedToken {
  readonly token: string;
  readonly kid: string;
  readonly expiresAt: Date;
  readonly claims: EmbedTokenClaims;
}

export interface VerifyOptions {
  readonly now?: number;
  readonly expectedKid?: string;
  /** Rejects a token whose lifetime is longer than this, regardless of `exp`. */
  readonly maxTtlSeconds?: number;
}

/**
 * Builds the claim set from already-authorized server-side records.
 *
 * Callers must not pass values that came from the browser: `role` is validated against the three
 * roles the installed release actually has, and the identifiers are expected to be the persisted
 * opaque ones from `automation_external_identities`.
 */
export function buildEmbedTokenClaims(input: EmbedTokenClaimsInput): EmbedTokenClaims {
  if (!isVendorProjectRole(input.role)) {
    throw new EmbedTokenError(
      'EMBED_TOKEN_CLAIMS_INVALID',
      `role ${JSON.stringify(input.role)} is not a project role this release supports`,
    );
  }
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_EMBED_TOKEN_TTL_SECONDS;
  if (
    !Number.isInteger(ttlSeconds) ||
    ttlSeconds < MIN_EMBED_TOKEN_TTL_SECONDS ||
    ttlSeconds > MAX_EMBED_TOKEN_TTL_SECONDS
  ) {
    throw new EmbedTokenError(
      'EMBED_TOKEN_CLAIMS_INVALID',
      `ttl must be an integer between ${MIN_EMBED_TOKEN_TTL_SECONDS} and ${MAX_EMBED_TOKEN_TTL_SECONDS} seconds`,
    );
  }
  if (!isPlausibleIdentifier(input.externalUserId)) {
    throw new EmbedTokenError(
      'EMBED_TOKEN_CLAIMS_INVALID',
      'externalUserId is missing or malformed',
    );
  }
  if (!isPlausibleIdentifier(input.externalProjectId)) {
    throw new EmbedTokenError(
      'EMBED_TOKEN_CLAIMS_INVALID',
      'externalProjectId is missing or malformed',
    );
  }

  const nowMs = input.now ?? Date.now();
  const iat = Math.floor(nowMs / 1000);
  return {
    externalUserId: input.externalUserId,
    externalProjectId: input.externalProjectId,
    role: input.role,
    firstName: sanitizeName(input.firstName),
    lastName: sanitizeName(input.lastName),
    iat,
    exp: iat + ttlSeconds,
    jti: randomUUID(),
  };
}

/**
 * Signs a claim set with RS256 and an explicit `kid`.
 *
 * The algorithm is not a parameter. Accepting one would be the classic algorithm-confusion bug in
 * waiting, so the only algorithm this function can ever produce is RS256.
 */
export function signEmbedToken(input: {
  readonly claims: EmbedTokenClaims;
  readonly kid: string;
  readonly privateKeyPem: string;
  readonly now?: number;
}): SignedEmbedToken {
  if (!isKidShape(input.kid)) {
    throw new EmbedTokenError('EMBED_TOKEN_KID_MISMATCH', 'signing key id is missing or malformed');
  }
  const privateKey = parsePrivateKey(input.privateKeyPem);
  const header = { alg: EMBED_TOKEN_ALGORITHM, typ: 'JWT', kid: input.kid };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(input.claims))}`;

  let signature: Buffer;
  try {
    signature = sign('RSA-SHA256', Buffer.from(signingInput, 'utf8'), privateKey);
  } catch {
    // Deliberately loses the underlying error: crypto errors can echo key material.
    throw new EmbedTokenError(
      'EMBED_TOKEN_SIGNING_FAILED',
      'the signing key could not produce a signature',
    );
  }

  const nowSeconds = input.now ?? Math.floor(Date.now() / 1000);
  return {
    token: `${signingInput}.${base64url(signature)}`,
    kid: input.kid,
    // Derived from the claims, not from the clock, so a token always reports the expiry it carries.
    expiresAt: new Date(
      input.claims.exp * 1000 > 0
        ? input.claims.exp * 1000
        : (nowSeconds + DEFAULT_EMBED_TOKEN_TTL_SECONDS) * 1000,
    ),
    claims: input.claims,
  };
}

/**
 * Verifies a token the way the vendor would, for our own tests and diagnostics.
 *
 * This exists so a unit test can prove the signature, header, and expiry rather than assert that a
 * string looks like a JWT. It is not a substitute for the vendor accepting a token: only a real
 * exchange against the licensed release proves that (`P5-090`).
 */
export function verifyEmbedToken(
  token: string,
  publicKeyPem: string,
  options: VerifyOptions = {},
): EmbedTokenClaims {
  const segments = token.split('.');
  if (segments.length !== 3) {
    throw new EmbedTokenError('EMBED_TOKEN_INVALID', 'token is not a three-part JWT');
  }
  const [encodedHeader, encodedPayload, encodedSignature] = segments as [string, string, string];

  const header = parseSegment(encodedHeader);
  if (header.alg !== EMBED_TOKEN_ALGORITHM) {
    // 'none' and HS256 land here, which is the whole point of checking before verifying.
    throw new EmbedTokenError('EMBED_TOKEN_ALGORITHM_REFUSED', 'token does not use RS256');
  }
  if (typeof header.kid !== 'string' || !isKidShape(header.kid)) {
    throw new EmbedTokenError('EMBED_TOKEN_KID_MISMATCH', 'token has no usable kid');
  }
  if (options.expectedKid !== undefined && header.kid !== options.expectedKid) {
    throw new EmbedTokenError('EMBED_TOKEN_KID_MISMATCH', 'token was signed by a different key');
  }

  const claims = parseSegment(encodedPayload) as unknown as EmbedTokenClaims;
  const publicKey = createPublicKey(publicKeyPem);
  const ok = verify(
    'RSA-SHA256',
    Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8'),
    publicKey,
    fromBase64url(encodedSignature),
  );
  if (!ok) {
    throw new EmbedTokenError('EMBED_TOKEN_INVALID', 'signature does not verify');
  }

  const nowSeconds = options.now ?? Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) {
    throw new EmbedTokenError('EMBED_TOKEN_EXPIRED', 'token has expired');
  }
  if (typeof claims.iat === 'number' && options.maxTtlSeconds !== undefined) {
    if (claims.exp - claims.iat > options.maxTtlSeconds) {
      throw new EmbedTokenError(
        'EMBED_TOKEN_INVALID',
        'token lifetime exceeds the permitted maximum',
      );
    }
  }
  return claims;
}

/**
 * The only representation of a token that may reach a log line or an audit record.
 *
 * Kept as a function, not a convention, so that call sites have an obvious alternative to
 * interpolating the token itself.
 */
export function describeEmbedTokenForLog(token: string): {
  readonly kid: string | null;
  readonly iat: number | null;
  readonly exp: number | null;
  readonly jti: string | null;
} {
  try {
    const segments = token.split('.');
    const header = segments[0] === undefined ? {} : parseSegment(segments[0]);
    const payload = segments[1] === undefined ? {} : parseSegment(segments[1]);
    return {
      kid: typeof header.kid === 'string' ? header.kid : null,
      iat: typeof payload.iat === 'number' ? payload.iat : null,
      exp: typeof payload.exp === 'number' ? payload.exp : null,
      jti: typeof payload.jti === 'string' ? payload.jti : null,
    };
  } catch {
    return { kid: null, iat: null, exp: null, jti: null };
  }
}

export function redactEmbedToken(): string {
  return '[redacted-jwt]';
}

function parsePrivateKey(pem: string): KeyObject {
  if (typeof pem !== 'string' || pem.trim().length === 0) {
    throw new EmbedTokenError('EMBED_TOKEN_KEY_UNAVAILABLE', 'no signing key is configured');
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new EmbedTokenError(
      'EMBED_TOKEN_KEY_MALFORMED',
      'signing key is not a readable PEM private key',
    );
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'rsa') {
    throw new EmbedTokenError(
      'EMBED_TOKEN_KEY_MALFORMED',
      'signing key must be an RSA private key',
    );
  }
  const modulusLength = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (modulusLength < MIN_RSA_MODULUS_BITS) {
    throw new EmbedTokenError(
      'EMBED_TOKEN_KEY_MALFORMED',
      `signing key must be at least ${MIN_RSA_MODULUS_BITS} bits`,
    );
  }
  return key;
}

function isVendorProjectRole(role: string): role is VendorProjectRole {
  return (VENDOR_PROJECT_ROLES as readonly string[]).includes(role);
}

function isKidShape(kid: string): boolean {
  return typeof kid === 'string' && /^[A-Za-z0-9._-]{8,64}$/u.test(kid);
}

function isPlausibleIdentifier(value: string): boolean {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{4,128}$/u.test(value);
}

/** Truncates and strips control characters: these end up rendered inside the vendor UI. */
function sanitizeName(value: string): string {
  if (typeof value !== 'string') {
    return '';
  }
  return [...value]
    .filter((character) => {
      const code = character.codePointAt(0) ?? 0;
      // C0 controls and DEL are never meaningful in a display name, and they exist only to corrupt
      // whatever renders them.
      return code > 0x1f && code !== 0x7f;
    })
    .join('')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

function parseSegment(segment: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(fromBase64url(segment)).toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('segment is not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new EmbedTokenError('EMBED_TOKEN_INVALID', 'token segment is not valid base64url JSON');
  }
}

function base64url(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function fromBase64url(input: string): Buffer {
  return Buffer.from(input, 'base64url');
}
