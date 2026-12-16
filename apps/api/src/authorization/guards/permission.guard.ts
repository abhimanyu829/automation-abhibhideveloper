import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  AuthorizationService,
  type AuthorizationEvaluator,
  type DenialActor,
} from '../authorization.service';
import { AuthorizationDeniedError, StepUpRequiredError } from '../authorization.errors';
import type { AuthorizationContext, PlatformContext } from '../contexts';
import { PLATFORM_STAFF_METADATA, readMetadataFlag, readRequiredPermissions } from '../decorators';
import {
  attachPlatformContext,
  readAttachedPlatformContext,
  readAttachedTenantContext,
  readAttachedWorkspaceContext,
  readRequestAuth,
  type RequestWithAuthorization,
} from '../request-context';

/**
 * Enforces `@RequirePermission(...)` and `@PlatformStaff()`.
 *
 * Runs after `TenantGuard`, and fails closed if the context a permission needs is not on the
 * request: a permission that cannot be evaluated is not a permission that passes. Each
 * required permission is checked against the context of *its own* scope, which is how the
 * tenant and platform namespaces stay apart — a `platform.*` key is answered only by the
 * platform context, never by a tenant context that happens to hold every tenant permission
 * (AUD-198).
 *
 * A platform permission also requires a stepped-up session (`auth_level = 'mfa'`, ADR-015
 * §5): the highest-value authority in the system must not be reachable from a password-only
 * session, and the denial happens here rather than at the resource because it is a property
 * of the authority, not of the resource.
 *
 * Boundary worth naming: an `account.*` permission is satisfied by whichever context is on
 * the request. Account-only routes (own password, own sessions) are the authentication
 * module's surface and are not expected to route through this guard; when they do, a caller
 * with no membership and no staff row is refused with `context_required` rather than
 * assumed to hold the permission.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthorizationService) private readonly authorization: AuthorizationEvaluator,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithAuthorization>();

    const required = readRequiredPermissions(this.reflector, context);
    const platformStaffRequired = readMetadataFlag(
      this.reflector,
      context,
      PLATFORM_STAFF_METADATA,
    );
    if (required.length === 0 && !platformStaffRequired) {
      return true;
    }

    const auth = readRequestAuth(request);
    const tenantContext = readAttachedTenantContext(request);
    const actor: DenialActor = {
      userId: auth.userId,
      // Only a verified tenant may receive the denial row; otherwise it is tenant-less so its
      // own actor can still read it.
      tenantId: tenantContext?.tenantId ?? null,
    };

    const platformScopeRequired = required.some(
      (permission) => this.authorization.scopeOf(permission) === 'platform',
    );

    let platformContext = readAttachedPlatformContext(request);
    if (platformStaffRequired || platformScopeRequired) {
      if (auth.authLevel !== 'mfa') {
        throw new StepUpRequiredError();
      }
      if (platformContext === undefined) {
        platformContext = await this.authorization.resolvePlatformStaff(auth.userId);
        attachPlatformContext(request, platformContext);
      }
    }

    for (const permission of required) {
      const scope = this.authorization.scopeOf(permission);
      if (scope === null) {
        // RBAC-168: a key the catalogue does not know is denied, and the denial is recorded.
        return await this.authorization.denyUnknownPermission(actor, permission);
      }
      const target = this.contextForScope(scope, request, platformContext);
      await this.authorization.assertPermission(target, permission);
    }

    return true;
  }

  /**
   * Picks the context a permission of this scope must be evaluated against.
   *
   * A missing context is a refusal, not a reason to look for a more permissive one.
   */
  private contextForScope(
    scope: 'tenant' | 'workspace' | 'platform' | 'account',
    request: RequestWithAuthorization,
    platformContext: PlatformContext | undefined,
  ): AuthorizationContext {
    switch (scope) {
      case 'platform':
        if (platformContext !== undefined) {
          return platformContext;
        }
        break;
      case 'tenant': {
        const tenantContext = readAttachedTenantContext(request);
        if (tenantContext !== undefined) {
          return tenantContext;
        }
        break;
      }
      case 'workspace': {
        const workspaceContext = readAttachedWorkspaceContext(request);
        if (workspaceContext !== undefined) {
          return workspaceContext;
        }
        break;
      }
      case 'account': {
        const accountContext =
          readAttachedTenantContext(request) ??
          readAttachedWorkspaceContext(request) ??
          platformContext;
        if (accountContext !== undefined) {
          return accountContext;
        }
        break;
      }
    }
    throw new AuthorizationDeniedError('context_required');
  }
}
