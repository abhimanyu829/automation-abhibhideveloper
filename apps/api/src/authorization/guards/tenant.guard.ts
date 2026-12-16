import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthorizationService, type AuthorizationEvaluator } from '../authorization.service';
import { MembershipRequiredError, WorkspaceAccessDeniedError } from '../authorization.errors';
import { readMetadataFlag, readRequiredPermissions, TENANT_SCOPED_METADATA } from '../decorators';
import {
  attachTenantContext,
  attachWorkspaceContext,
  readAttachedTenantContext,
  readRequestAuth,
  type RequestWithAuthorization,
} from '../request-context';
import {
  TENANT_ID_HEADER,
  TENANT_ID_PARAM,
  WORKSPACE_ID_HEADER,
  WORKSPACE_ID_PARAM,
  readSelector,
} from '../selectors';

/**
 * Establishes the tenant — and, where the route names one, the workspace — this request acts
 * in, and attaches both to the request.
 *
 * This guard runs first (`AUTHORIZATION_GUARDS` lists them in order). It resolves; the
 * `PermissionGuard` decides. Splitting the two keeps "which tenant is this?" answerable on
 * its own, and it means the same resolution is reused whether a route needs one permission,
 * five, or a workspace context.
 *
 * Selector handling is the part that has to be unforgiving. The tenant and workspace ids a
 * client sends are *requests to be evaluated*, never authority: a header and a route
 * parameter that disagree are refused rather than resolved by precedence, and a route that
 * requires a workspace-scope permission but names no workspace is refused rather than
 * evaluated against "some" workspace.
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    // Explicit token for the same reason as everywhere else in this repo (ADR-006): the test
    // transform does not emit design:paramtypes, so a class-typed parameter would be undefined.
    @Inject(AuthorizationService) private readonly authorization: AuthorizationEvaluator,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<RequestWithAuthorization>();

    const tenantScoped = readMetadataFlag(this.reflector, context, TENANT_SCOPED_METADATA);
    const required = readRequiredPermissions(this.reflector, context);
    const tenantScopesRequired = required.some((permission) => {
      const scope = this.authorization.scopeOf(permission);
      return scope === 'tenant' || scope === 'workspace';
    });

    if (!tenantScoped && !tenantScopesRequired) {
      // Nothing on this route is tenant-scoped: it is the auth/health/account surface's
      // business, and resolving a tenant here would deny requests that legitimately have none.
      return true;
    }

    const auth = readRequestAuth(request);

    const tenantSelector = readSelector(request, TENANT_ID_HEADER, TENANT_ID_PARAM);
    if (tenantSelector.kind === 'conflict') {
      throw new MembershipRequiredError('conflicting_tenant_selector');
    }
    const requestedTenantId = tenantSelector.kind === 'present' ? tenantSelector.value : null;

    const resolved =
      readAttachedTenantContext(request) ??
      (await this.authorization.resolveTenantContext(auth.userId, requestedTenantId));
    attachTenantContext(request, resolved);

    const workspaceScopesRequired = required.some(
      (permission) => this.authorization.scopeOf(permission) === 'workspace',
    );
    const workspaceSelector = readSelector(request, WORKSPACE_ID_HEADER, WORKSPACE_ID_PARAM);

    if (workspaceSelector.kind === 'conflict') {
      throw new WorkspaceAccessDeniedError('conflicting_workspace_selector');
    }
    if (!workspaceScopesRequired && workspaceSelector.kind === 'absent') {
      // A tenant-scoped route that names no workspace is not blocked by workspace state.
      return true;
    }
    if (workspaceSelector.kind === 'absent') {
      throw new WorkspaceAccessDeniedError('workspace_selector_required');
    }

    const workspaceContext = await this.authorization.resolveWorkspaceContext(
      resolved,
      workspaceSelector.value,
    );
    attachWorkspaceContext(request, workspaceContext);
    return true;
  }
}
