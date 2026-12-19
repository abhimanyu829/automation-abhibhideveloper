import { generateKeyPairSync } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { ActivepiecesError } from '../../src/integrations/activepieces/activepieces.errors';
import {
  DEFAULT_EMBED_TOKEN_TTL_SECONDS,
  MAX_EMBED_TOKEN_TTL_SECONDS,
  EmbedTokenError,
  buildEmbedTokenClaims,
  describeEmbedTokenForLog,
  redactEmbedToken,
  signEmbedToken,
  verifyEmbedToken,
} from '../../src/integrations/activepieces/activepieces.embed-token';
import { ActivepiecesEmbedSessionService } from '../../src/integrations/activepieces/activepieces.embed-session.service';
import {
  EnvironmentSigningKeyResolver,
  type SigningKeyRecord,
  type SigningKeySecretResolver,
} from '../../src/integrations/activepieces/activepieces.signing-keys';
import type { ActivepiecesAdapter } from '../../src/integrations/activepieces/activepieces.adapter';

/**
 * Embed-token unit tests.
 *
 * The keypair is generated at test time and exists only in this process: there is no signing key in
 * the repository, in fixtures on disk, or in the environment. What these tests prove is shape and
 * refusal behaviour — that the claims are the ones the vendor reads, that the algorithm cannot be
 * chosen by a caller, and that every malformed input fails closed. Only a real exchange against a
 * licensed release proves the vendor accepts a token (`P5-090`, BLOCKED_BY_LICENSE).
 */

const KID = 'embed-test-key-0001';

let privatePem: string;
let publicPem: string;
let otherPublicPem: string;
let ecPrivatePem: string;

const NOW = 1_800_000_000_000;
const OPTS = {
  externalUserId: 'apu_0123456789abcdef0123456789abcdef',
  externalProjectId: 'apa_0123456789abcdef0123456789abcdef',
  role: 'EDITOR',
  firstName: 'Ada',
  lastName: 'Lovelace',
};

function claimsInput(overrides: Partial<typeof OPTS> & { ttlSeconds?: number } = {}) {
  return { ...OPTS, ...overrides, now: NOW };
}

beforeAll(() => {
  const first = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  privatePem = first.privateKey;
  publicPem = first.publicKey;
  otherPublicPem = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).publicKey;
  ecPrivatePem = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  }).privateKey;
}, 60_000);

function minted(overrides: { ttlSeconds?: number } = {}) {
  const claims = buildEmbedTokenClaims(claimsInput(overrides));
  return signEmbedToken({ claims, kid: KID, privateKeyPem: privatePem });
}

describe('embed token claims', () => {
  it('P5-073/P5-089 carries exactly the fields the pinned release reads, and no more', () => {
    const claims = buildEmbedTokenClaims(claimsInput());
    expect(Object.keys(claims).sort()).toEqual(
      [
        'exp',
        'externalProjectId',
        'externalUserId',
        'firstName',
        'iat',
        'jti',
        'lastName',
        'role',
      ].sort(),
    );
    // Deliberately absent: the piece-filter claims (`version`, `pieceSet`, `pieces`) and any email.
    expect(claims).not.toHaveProperty('version');
    expect(claims).not.toHaveProperty('pieceSet');
    expect(claims).not.toHaveProperty('pieces');
    expect(JSON.stringify(claims)).not.toContain('@');
  });

  it('P5-074/P5-075 uses the persisted opaque identifiers it is given', () => {
    const claims = buildEmbedTokenClaims(claimsInput());
    expect(claims.externalUserId).toBe(OPTS.externalUserId);
    expect(claims.externalProjectId).toBe(OPTS.externalProjectId);
  });

  it('P5-076 accepts only a role the installed release has', () => {
    for (const role of ['ADMIN', 'EDITOR', 'VIEWER']) {
      expect(buildEmbedTokenClaims(claimsInput({ role })).role).toBe(role);
    }
    for (const role of ['SUPERUSER', 'OWNER', 'admin', '', 'PLATFORM_ADMIN']) {
      expect(() => buildEmbedTokenClaims(claimsInput({ role })), role).toThrow(EmbedTokenError);
    }
  });

  it('P5-077 defaults to a short lifetime and refuses a long one', () => {
    const nowSeconds = Math.floor(NOW / 1000);
    const claims = buildEmbedTokenClaims(claimsInput());
    expect(claims.iat).toBe(nowSeconds);
    expect(claims.exp - claims.iat).toBe(DEFAULT_EMBED_TOKEN_TTL_SECONDS);
    expect(DEFAULT_EMBED_TOKEN_TTL_SECONDS).toBeLessThanOrEqual(MAX_EMBED_TOKEN_TTL_SECONDS);

    for (const ttlSeconds of [0, 29, MAX_EMBED_TOKEN_TTL_SECONDS + 1, 3600]) {
      expect(() => buildEmbedTokenClaims(claimsInput({ ttlSeconds })), String(ttlSeconds)).toThrow(
        /ttl must be an integer between/u,
      );
    }
  });

  it('refuses identifiers that could have come from a browser form', () => {
    expect(() => buildEmbedTokenClaims(claimsInput({ externalUserId: '' }))).toThrow(
      EmbedTokenError,
    );
    expect(() => buildEmbedTokenClaims(claimsInput({ externalProjectId: 'proj 1' }))).toThrow(
      EmbedTokenError,
    );
    expect(() =>
      buildEmbedTokenClaims(claimsInput({ externalProjectId: 'a'.repeat(200) })),
    ).toThrow(EmbedTokenError);
  });

  it('strips control characters from names rendered inside the vendor UI', () => {
    const claims = buildEmbedTokenClaims(
      claimsInput({ firstName: 'Ada\u0000\u001b<script>', lastName: '\u0007' }),
    );
    expect(claims.firstName).toBe('Ada<script>');
    expect(claims.lastName.length).toBeLessThanOrEqual(100);
  });
});

describe('embed token signing', () => {
  it('P5-071 signs with RS256 and the signature verifies', () => {
    const token = minted();
    const [headerSegment, payloadSegment, signatureSegment] = token.token.split('.');
    const header = JSON.parse(Buffer.from(headerSegment ?? '', 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: 'RS256', typ: 'JWT', kid: KID });
    expect(signatureSegment).toBeDefined();

    const verified = verifyEmbedToken(token.token, publicPem, {
      expectedKid: KID,
      now: Math.floor(NOW / 1000),
    });
    expect(verified.externalUserId).toBe(OPTS.externalUserId);
    expect(payloadSegment).toBeDefined();
  });

  it('P5-072 requires a well-formed kid and puts it in the header', () => {
    const claims = buildEmbedTokenClaims(claimsInput());
    for (const kid of ['', 'short', 'has space', 'k'.repeat(65), "kid'--"]) {
      expect(() => signEmbedToken({ claims, kid, privateKeyPem: privatePem }), kid).toThrow(
        EmbedTokenError,
      );
    }
  });

  it('P5-079/P5-080 fails closed on missing, malformed, or non-RSA key material', () => {
    const claims = buildEmbedTokenClaims(claimsInput());
    expect(() => signEmbedToken({ claims, kid: KID, privateKeyPem: '' })).toThrow(
      /no signing key is configured/u,
    );
    expect(() => signEmbedToken({ claims, kid: KID, privateKeyPem: 'not-a-key' })).toThrow(
      /not a readable PEM/u,
    );
    expect(() => signEmbedToken({ claims, kid: KID, privateKeyPem: ecPrivatePem })).toThrow(
      /must be an RSA private key/u,
    );
    // A public key is not a signing key, even though it parses as PEM.
    expect(() => signEmbedToken({ claims, kid: KID, privateKeyPem: publicPem })).toThrow(
      /not a readable PEM private key/u,
    );
  });

  it('P5-085 rejects a tampered payload', () => {
    const token = minted().token;
    const [header, payload, signature] = token.split('.');
    const decoded = JSON.parse(Buffer.from(payload ?? '', 'base64url').toString('utf8'));
    const tampered = Buffer.from(JSON.stringify({ ...decoded, role: 'ADMIN' })).toString(
      'base64url',
    );
    expect(() =>
      verifyEmbedToken(`${header}.${tampered}.${signature}`, publicPem, {
        now: Math.floor(NOW / 1000),
      }),
    ).toThrow(/signature does not verify/u);
  });

  it('P5-086 rejects a token signed by a different key', () => {
    const token = minted().token;
    // Correct key id, wrong public key: the vendor would fail the same way, since it verifies against
    // the public key stored for that kid.
    expect(() => verifyEmbedToken(token, otherPublicPem, { now: Math.floor(NOW / 1000) })).toThrow(
      /signature does not verify|different key/u,
    );
    expect(() =>
      verifyEmbedToken(token, publicPem, {
        expectedKid: 'embed-test-key-9999',
        now: Math.floor(NOW / 1000),
      }),
    ).toThrow(/different key/u);
  });

  it('refuses an algorithm the vendor never accepts', () => {
    const token = minted().token;
    const [, payload, signature] = token.split('.');
    for (const alg of ['none', 'HS256', 'RS512']) {
      const header = Buffer.from(JSON.stringify({ alg, typ: 'JWT', kid: KID })).toString(
        'base64url',
      );
      expect(() => verifyEmbedToken(`${header}.${payload}.${signature}`, publicPem), alg).toThrow(
        /does not use RS256/u,
      );
    }
  });

  it('P5-084 refuses an expired token locally, mirroring what the vendor enforces', () => {
    const token = minted({ ttlSeconds: 60 }).token;
    expect(() => verifyEmbedToken(token, publicPem, { now: Math.floor(NOW / 1000) + 61 })).toThrow(
      /has expired/u,
    );
  });

  it('refuses a malformed token before parsing anything', () => {
    for (const bad of ['', 'a.b', 'a.b.c.d', 'header.payload.signature']) {
      expect(() => verifyEmbedToken(bad, publicPem), bad).toThrow(EmbedTokenError);
    }
  });
});

describe('embed token handling', () => {
  it('P5-082/P5-083 produces a loggable description that contains no token material', () => {
    const token = minted().token;
    const description = describeEmbedTokenForLog(token);
    expect(description.kid).toBe(KID);
    expect(description.exp).toBeGreaterThan(description.iat ?? 0);
    expect(JSON.stringify(description)).not.toContain(token);
    expect(JSON.stringify(description)).not.toContain(token.split('.')[2] ?? '');
    expect(redactEmbedToken()).toBe('[redacted-jwt]');
    // A token that cannot be parsed yields nulls rather than throwing inside a log call.
    expect(describeEmbedTokenForLog('garbage')).toEqual({
      kid: null,
      iat: null,
      exp: null,
      jti: null,
    });
  });
});

interface LoggerCall {
  readonly level: string;
  readonly payload: unknown;
}

function fakeLogger(calls: LoggerCall[]) {
  const logger = {
    info: (payload: unknown, message?: string) =>
      calls.push({ level: 'info', payload: [payload, message] }),
    warn: (payload: unknown, message?: string) =>
      calls.push({ level: 'warn', payload: [payload, message] }),
    error: (payload: unknown, message?: string) =>
      calls.push({ level: 'error', payload: [payload, message] }),
    debug: () => undefined,
    child: () => logger,
  };
  return logger;
}

function fakeAdapter(outcome: 'licensed' | 'unlicensed'): {
  adapter: ActivepiecesAdapter;
  gateCalls: string[];
} {
  const gateCalls: string[] = [];
  const adapter = {
    requireCapability: (id: string) => {
      gateCalls.push(id);
      if (outcome === 'unlicensed') {
        throw new ActivepiecesError(
          'ACTIVEPIECES_FEATURE_NOT_LICENSED',
          'embedding requires a licence.',
        );
      }
      return { id, state: 'AVAILABLE' };
    },
  } as unknown as ActivepiecesAdapter;
  return { adapter, gateCalls };
}

function keyStore(key: SigningKeyRecord | null, consulted: string[]) {
  return {
    activeKey: async () => {
      consulted.push('activeKey');
      return key;
    },
  } as unknown as ConstructorParameters<typeof ActivepiecesEmbedSessionService>[1];
}

const ACTIVE_KEY: SigningKeyRecord = {
  kid: KID,
  algorithm: 'RS256',
  secretRef: 'TEST_EMBED_SIGNING_KEY_PEM',
  state: 'active',
  createdAt: new Date('2026-01-01T00:00:00Z'),
  retiredAt: null,
};

function resolverReturning(value: string | null): SigningKeySecretResolver {
  return { resolve: async () => value };
}

describe('embed session service', () => {
  const request = {
    externalProjectId: OPTS.externalProjectId,
    externalUserId: OPTS.externalUserId,
    role: OPTS.role,
    firstName: OPTS.firstName,
    lastName: OPTS.lastName,
    correlationId: 'test-correlation-0001',
  };

  it('P5-008/P5-014 refuses before touching a key when no licence is confirmed', async () => {
    const { adapter, gateCalls } = fakeAdapter('unlicensed');
    const consulted: string[] = [];
    const calls: LoggerCall[] = [];
    const service = new ActivepiecesEmbedSessionService(
      adapter,
      keyStore(ACTIVE_KEY, consulted),
      resolverReturning(privatePem),
      fakeLogger(calls) as never,
    );

    await expect(service.mint(request)).rejects.toMatchObject({
      code: 'ACTIVEPIECES_FEATURE_NOT_LICENSED',
    });
    expect(gateCalls).toEqual(['embed_session']);
    // The proof that the gate is first: the key store was never consulted.
    expect(consulted).toEqual([]);
  });

  it('refuses with an operator-facing code when licensed but no key is active', async () => {
    const { adapter } = fakeAdapter('licensed');
    const calls: LoggerCall[] = [];
    const service = new ActivepiecesEmbedSessionService(
      adapter,
      keyStore(null, []),
      resolverReturning(privatePem),
      fakeLogger(calls) as never,
    );
    await expect(service.mint(request)).rejects.toMatchObject({
      code: 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
    });
  });

  it('refuses when the secret reference does not resolve, without signing', async () => {
    const { adapter } = fakeAdapter('licensed');
    const calls: LoggerCall[] = [];
    const service = new ActivepiecesEmbedSessionService(
      adapter,
      keyStore(ACTIVE_KEY, []),
      resolverReturning(null),
      fakeLogger(calls) as never,
    );
    await expect(service.mint(request)).rejects.toMatchObject({
      code: 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
    });
    expect(JSON.stringify(calls)).not.toContain('eyJ');
  });

  it('P5-071/P5-082 mints a verifiable token and logs only metadata', async () => {
    const { adapter } = fakeAdapter('licensed');
    const calls: LoggerCall[] = [];
    const service = new ActivepiecesEmbedSessionService(
      adapter,
      keyStore(ACTIVE_KEY, []),
      resolverReturning(privatePem),
      fakeLogger(calls) as never,
    );

    const session = await service.mint(request);
    const verified = verifyEmbedToken(session.token, publicPem, { expectedKid: KID });
    expect(verified.role).toBe('EDITOR');
    expect(session.kid).toBe(KID);
    expect(session.expiresAt.getTime()).toBe(session.claims.exp * 1000);

    const logged = JSON.stringify(calls);
    expect(logged).not.toContain(session.token);
    // Not even a segment of it: a leaked payload is a leaked identity.
    for (const segment of session.token.split('.')) {
      expect(logged).not.toContain(segment);
    }
    expect(logged).toContain(KID);
  });

  it('reports readiness without minting a token', async () => {
    const unlicensed = new ActivepiecesEmbedSessionService(
      fakeAdapter('unlicensed').adapter,
      keyStore(ACTIVE_KEY, []),
      resolverReturning(privatePem),
      fakeLogger([]) as never,
    );
    expect(await unlicensed.readiness()).toEqual({
      available: false,
      refusalCode: 'ACTIVEPIECES_FEATURE_NOT_LICENSED',
      keyId: null,
    });

    const licensed = new ActivepiecesEmbedSessionService(
      fakeAdapter('licensed').adapter,
      keyStore(ACTIVE_KEY, []),
      resolverReturning(privatePem),
      fakeLogger([]) as never,
    );
    expect(await licensed.readiness()).toEqual({ available: true, refusalCode: null, keyId: KID });

    const noKey = new ActivepiecesEmbedSessionService(
      fakeAdapter('licensed').adapter,
      keyStore(null, []),
      resolverReturning(privatePem),
      fakeLogger([]) as never,
    );
    expect(await noKey.readiness()).toEqual({
      available: false,
      refusalCode: 'EMBED_TOKEN_KEY_UNAVAILABLE',
      keyId: null,
    });
  });
});

describe('environment secret resolver', () => {
  it('resolves only environment-shaped references', async () => {
    const resolver = new EnvironmentSigningKeyResolver();
    process.env['TEST_EMBED_SIGNING_KEY_PEM'] = privatePem;
    try {
      await expect(resolver.resolve('TEST_EMBED_SIGNING_KEY_PEM')).resolves.toBe(privatePem);
      // A path- or URL-shaped reference must not be treated as an environment variable name.
      await expect(resolver.resolve('vault://prod/ap/embed-signing')).resolves.toBeNull();
      await expect(resolver.resolve('../../etc/passwd')).resolves.toBeNull();
      await expect(resolver.resolve('TEST_EMBED_SIGNING_KEY_MISSING')).resolves.toBeNull();
      await expect(resolver.resolve('')).resolves.toBeNull();
    } finally {
      delete process.env['TEST_EMBED_SIGNING_KEY_PEM'];
    }
  });
});
