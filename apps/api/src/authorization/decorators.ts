import {
  SetMetadata,
  createParamDecorator,
  type CustomDecorator,
  type ExecutionContext,
} from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { AuthorizationDeniedError } from './authorization.errors';
import type { Permission } from './permissions';
import {
  readAttachedPlatformContext,
  readAttachedTenantContext,
  readAttachedWorkspaceContext,
  type RequestWithAuthorization,
} from './request-context';

/**
 * The declarative surface of the authorization layer.
 *
 * A route states what it needs and the guards enforce it, so the rule is visible next to the
 * handler instead of buried in a service:
 *
 * ```ts
 * @UseGuards(...AUTHORIZATION_GUARDS)
 * @Controller('tenants/:tenantId/workspaces/:workspaceId')
 * class WorkspaceMembersController {
 *   @Get('members')
 *   @TenantScoped()
 *   @RequirePermission('workspace.members.read')
 *   list(@CurrentWorkspaceContext() workspace: WorkspaceContext) { … }
 * }
 * ```
 *
 * `@RequirePermission` is typed with the permission union, so a misspelt key is a build
 * failure. The runtime check in `assertPermission` remains, because metadata is read back as
 * `unknown` and a guard must never trust it.
 */

export const REQUIRE_PERMISSION_METADATA = 'authorization:require-permission';
export const TENANT_SCOPED_METADATA = 'authorization:tenant-scoped';
export const PLATFORM_STAFF_METADATA = 'authorization:platform-staff';

/** Requires every listed permission. Several permissions mean "all of these", never "any". */
export function RequirePermission(...permissions: readonly Permission[]): CustomDecorator<string> {
  if (permissions.length === 0) {
    throw new Error('@RequirePermission() needs at least one permission');
  }
  return SetMetadata(REQUIRE_PERMISSION_METADATA, permissions);
}

/** Requires a verified tenant context, and a workspace context when the route names one. */
export function TenantScoped(): CustomDecorator<string> {
  return SetMetadata(TENANT_SCOPED_METADATA, true);
}

/** Requires an active platform staff membership — a different authority from any tenant role. */
export function PlatformStaff(): CustomDecorator<string> {
  return SetMetadata(PLATFORM_STAFF_METADATA, true);
}

/**
 * Reads the tenant context the guard resolved.
 *
 * It throws when the context is absent rather than handing the handler `undefined`: a
 * missing context means the guard did not run, and a handler that then queries "the current
 * tenant" would either crash obscurely or, worse, fall back to something. Failing here names
 * the wiring defect at the point it occurs.
 */
export const CurrentTenantContext = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => {
    const request = context.switchToHttp().getRequest<RequestWithAuthorization>();
    const tenantContext = readAttachedTenantContext(request);
    if (tenantContext === undefined) {
      throw new AuthorizationDeniedError('context_required');
    }
    return tenantContext;
  },
);

/** Reads the workspace context the guard resolved, with the same fail-closed rule. */
export const CurrentWorkspaceContext = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => {
    const request = context.switchToHttp().getRequest<RequestWithAuthorization>();
    const workspaceContext = readAttachedWorkspaceContext(request);
    if (workspaceContext === undefined) {
      throw new AuthorizationDeniedError('context_required');
    }
    return workspaceContext;
  },
);

/** Reads the platform context the guard resolved, with the same fail-closed rule. */
export const CurrentPlatformContext = createParamDecorator(
  (_data: unknown, context: ExecutionContext) => {
    const request = context.switchToHttp().getRequest<RequestWithAuthorization>();
    const platformContext = readAttachedPlatformContext(request);
    if (platformContext === undefined) {
      throw new AuthorizationDeniedError('context_required');
    }
    return platformContext;
  },
);

/**
 * The permissions a handler requires, read from handler then class.
 *
 * `getAllAndOverride` means a handler-level `@RequirePermission` replaces a class-level one
 * instead of stacking with it; that is the documented Nest behaviour and it keeps a class
 * default from silently widening a stricter handler.
 */
export function readRequiredPermissions(
  reflector: Reflector,
  context: ExecutionContext,
): readonly string[] {
  const value = reflector.getAllAndOverride<unknown>(REQUIRE_PERMISSION_METADATA, [
    context.getHandler(),
    context.getClass(),
  ]);
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/** Reads a boolean metadata flag, handler-level winning over class-level. */
export function readMetadataFlag(
  reflector: Reflector,
  context: ExecutionContext,
  key: string,
): boolean {
  return (
    reflector.getAllAndOverride<unknown>(key, [context.getHandler(), context.getClass()]) === true
  );
}
