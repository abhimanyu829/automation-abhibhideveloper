import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { ROOT_LOGGER } from '../../common/logging/logging.module';
import { ActivepiecesAdapter } from './activepieces.adapter';
import { ActivepiecesError } from './activepieces.errors';
import {
  buildEmbedTokenClaims,
  describeEmbedTokenForLog,
  signEmbedToken,
  type EmbedTokenClaims,
} from './activepieces.embed-token';
import {
  AutomationSigningKeyStore,
  EnvironmentSigningKeyResolver,
  type SigningKeyRecord,
  type SigningKeySecretResolver,
} from './activepieces.signing-keys';

/**
 * Embed-session minting.
 *
 * The order of the two checks is the security property, not an implementation detail:
 *
 *   1. the adapter's capability gate runs first, so an unlicensed or unconfigured deployment refuses
 *      before a key is located, before any secret is read, and before a signature exists;
 *   2. only then is the active signing key resolved and used.
 *
 * A token minted here is short-lived, is returned to the caller and nowhere else, and is never
 * written to the database or to a log line. Callers log `summarizeEmbedSession(...)`, which is a
 * different type on purpose: handing a session object to a log call does not typecheck.
 */

export const ACTIVEPIECES_SIGNING_KEY_RESOLVER = 'ACTIVEPIECES_SIGNING_KEY_RESOLVER';

export interface EmbedSessionRequest {
  readonly externalProjectId: string;
  readonly externalUserId: string;
  readonly role: string;
  readonly firstName: string;
  readonly lastName: string;
  /** Seconds. Bounded by `buildEmbedTokenClaims`. */
  readonly ttlSeconds?: number;
  readonly correlationId: string | null;
}

export interface EmbedSession {
  readonly token: string;
  readonly kid: string;
  readonly expiresAt: Date;
  readonly claims: EmbedTokenClaims;
}

/** What a caller may record about an issued token. */
export interface EmbedSessionSummary {
  readonly kid: string;
  readonly expiresAt: Date;
  readonly issuedAt: number;
  readonly jti: string;
  readonly role: string;
}

export function summarizeEmbedSession(session: EmbedSession): EmbedSessionSummary {
  return {
    kid: session.kid,
    expiresAt: session.expiresAt,
    issuedAt: session.claims.iat,
    jti: session.claims.jti,
    role: session.claims.role,
  };
}

export interface EmbedSessionReadiness {
  readonly available: boolean;
  readonly refusalCode: string | null;
  readonly keyId: string | null;
}

@Injectable()
export class ActivepiecesEmbedSessionService {
  private readonly logger: Logger;

  constructor(
    @Inject(ActivepiecesAdapter) private readonly adapter: ActivepiecesAdapter,
    @Inject(AutomationSigningKeyStore) private readonly keys: AutomationSigningKeyStore,
    @Inject(ACTIVEPIECES_SIGNING_KEY_RESOLVER) private readonly resolver: SigningKeySecretResolver,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
  ) {
    this.logger = rootLogger.child({ component: 'activepieces-embed-session' });
  }

  /**
   * Mints a short-lived embed token, or refuses.
   *
   * Refusal codes, in the order they are reachable:
   *  - `ACTIVEPIECES_FEATURE_NOT_LICENSED` — no confirmed licence, or the registry refuses;
   *  - `ACTIVEPIECES_CAPABILITY_UNAVAILABLE` — licensed but misconfigured (no active key, unresolved
   *    secret, malformed key), which is an operator problem, not a customer problem;
   *  - `PHASE3_INGRESS_NOT_READY` — only reachable if the embed capability ever gains that dependency.
   */
  async mint(request: EmbedSessionRequest): Promise<EmbedSession> {
    // Gate first: no key lookup, no secret read, no signature when the capability is unavailable.
    this.adapter.requireCapability('embed_session', request.correlationId);

    const key = await this.requireActiveKey(request.correlationId);
    const privateKeyPem = await this.resolver.resolve(key.secretRef);
    if (privateKeyPem === null) {
      this.logger.error(
        { kid: key.kid, secretRef: key.secretRef, correlationId: request.correlationId },
        'Embed signing key could not be resolved',
      );
      throw new ActivepiecesError(
        'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
        'the embed signing key is not available to this deployment',
        { correlationId: request.correlationId, detail: 'secret reference did not resolve' },
      );
    }

    const claims = buildEmbedTokenClaims({
      externalUserId: request.externalUserId,
      externalProjectId: request.externalProjectId,
      role: request.role,
      firstName: request.firstName,
      lastName: request.lastName,
      ...(request.ttlSeconds === undefined ? {} : { ttlSeconds: request.ttlSeconds }),
    });

    const signed = signEmbedToken({ claims, kid: key.kid, privateKeyPem });
    const summary = describeEmbedTokenForLog(signed.token);
    this.logger.info(
      {
        kid: summary.kid,
        iat: summary.iat,
        exp: summary.exp,
        jti: summary.jti,
        role: claims.role,
        correlationId: request.correlationId,
      },
      'Issued an embed token',
    );

    return {
      token: signed.token,
      kid: signed.kid,
      expiresAt: signed.expiresAt,
      claims: signed.claims,
    };
  }

  /** Whether this deployment can mint at all. Used by status endpoints and diagnostics. */
  async readiness(correlationId: string | null = null): Promise<EmbedSessionReadiness> {
    try {
      this.adapter.requireCapability('embed_session', correlationId);
    } catch (error) {
      return {
        available: false,
        refusalCode:
          error instanceof ActivepiecesError ? error.code : 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
        keyId: null,
      };
    }
    const key = await this.keys.activeKey();
    return {
      available: key !== null,
      refusalCode: key === null ? 'EMBED_TOKEN_KEY_UNAVAILABLE' : null,
      keyId: key?.kid ?? null,
    };
  }

  private async requireActiveKey(correlationId: string | null): Promise<SigningKeyRecord> {
    const key = await this.keys.activeKey();
    if (key === null) {
      this.logger.error({ correlationId }, 'No active embed signing key is configured');
      throw new ActivepiecesError(
        'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
        'no active embed signing key is configured',
        { correlationId, detail: 'automation_signing_keys has no active row' },
      );
    }
    return key;
  }
}

/** The resolver a deployment gets when it binds none explicitly: environment-variable references. */
export function createDefaultSigningKeyResolver(): SigningKeySecretResolver {
  return new EnvironmentSigningKeyResolver();
}
