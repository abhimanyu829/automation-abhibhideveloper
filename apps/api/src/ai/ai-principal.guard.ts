import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { AuthorizationService } from '../authorization/authorization.service';
import { TENANT_ID_HEADER } from '../authorization/selectors';
import { aiKeyInvalid } from './ai.errors';
import { AiAccessKeyService, AI_KEY_HEADER } from './ai-keys.service';

/**
 * The request path's authentication, for two kinds of caller.
 *
 * A **workspace key** is checked first because a machine caller has no session: the raw secret is
 * resolved to its stored binding, and the tenant/workspace come from that row. A **session caller** is
 * then delegated to the existing `AuthGuard` — the exact same guard every other authenticated route
 * uses, so session expiry, MFA state, and account status keep one implementation.
 *
 * What this guard deliberately does not do:
 *  - it does not read `X-Tenant-Id`, `X-Workspace-Id`, or any other header for identity;
 *  - it does not fall back from a bad key to the session, because a caller that presents a key is
 *    asserting that identity, and silently using a different one would be confusing at best;
 *  - it does not accept the gateway master key here. That key belongs to the platform→gateway hop.
 */

/** What the guard attaches to the request. Immutable by construction. */
export interface AiPrincipal {
  readonly actorType: 'user' | 'service_key';
  /** The user id for a session caller; the key id for a service caller. */
  readonly actorId: string;
  readonly tenantId: string;
  readonly workspaceId: string | null;
  /** The user id any transaction scope should present. For a key, the issuing staff user. */
  readonly scopeUserId: string;
}

const PRINCIPAL_KEY = 'aiPrincipal';

/** Reads the principal a guard attached, or `null`. */
export function readAiPrincipal(request: Request): AiPrincipal | null {
  const value = (request as unknown as Record<string, unknown>)[PRINCIPAL_KEY];
  return typeof value === 'object' && value !== null ? (value as AiPrincipal) : null;
}

@Injectable()
export class AiPrincipalGuard implements CanActivate {
  constructor(
    @Inject(AiAccessKeyService) private readonly keys: AiAccessKeyService,
    @Inject(AuthGuard) private readonly sessionGuard: AuthGuard,
    // The *existing* tenant-context resolver: it re-reads the caller's membership in the named tenant and
    // refuses when that membership is missing, inactive, or ambiguous. Reusing it is the point — this
    // module must not invent a second way to decide which tenant a session is acting in.
    @Inject(AuthorizationService) private readonly authorization: AuthorizationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const presented = request.header(AI_KEY_HEADER);

    if (presented !== undefined) {
      const binding = await this.keys.resolve(presented);
      if (binding === null) {
        throw aiKeyInvalid('key_not_active');
      }
      if (binding.issuedByUserId === null) {
        // No issuing user means no scope principal for the tenant transaction. Fail closed rather than
        // inventing one: identity in this system is always a real, checkable row.
        throw aiKeyInvalid('key_has_no_principal');
      }
      attach(request, {
        actorType: 'service_key',
        actorId: binding.keyId,
        tenantId: binding.tenantId,
        workspaceId: binding.workspaceId,
        scopeUserId: binding.issuedByUserId,
      });
      return true;
    }

    // No key: this is a session caller, and the session guard is the authority on whether the caller is
    // authenticated at all. Its refusals propagate unchanged.
    const allowed = await this.sessionGuard.canActivate(context);
    if (!allowed) {
      return false;
    }

    const auth = readSessionAuth(request);
    if (auth === null) {
      return false;
    }

    // Which tenant this session acts in is a selector, and the header is only a selector: the resolver
    // re-reads the membership before anything is decided. A caller with no tenant (or with a header that
    // names one they do not belong to) is refused with the platform's own typed error.
    const selectedTenant = request.header(TENANT_ID_HEADER) ?? null;
    const tenantContext = await this.authorization.resolveTenantContext(
      auth.userId,
      selectedTenant ?? auth.tenantId,
    );
    attach(request, {
      actorType: 'user',
      actorId: auth.userId,
      tenantId: tenantContext.tenantId,
      // A session caller selects its workspace in the body; the service verifies membership before use.
      workspaceId: null,
      scopeUserId: auth.userId,
    });
    return true;
  }
}

function attach(request: Request, principal: AiPrincipal): void {
  (request as unknown as Record<string, unknown>)[PRINCIPAL_KEY] = Object.freeze(principal);
}

/** Structural read of what `AuthGuard` attached. */
function readSessionAuth(request: Request): { userId: string; tenantId: string | null } | null {
  const auth = (request as unknown as { auth?: unknown }).auth;
  if (typeof auth !== 'object' || auth === null) {
    return null;
  }
  const { userId, tenantId } = auth as { userId?: unknown; tenantId?: unknown };
  if (typeof userId !== 'string') {
    return null;
  }
  return { userId, tenantId: typeof tenantId === 'string' ? tenantId : null };
}
