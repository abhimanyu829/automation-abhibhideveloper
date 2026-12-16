import { UnauthenticatedError } from './authorization.errors';
import {
  isPlatformContext,
  isTenantContext,
  isWorkspaceContext,
  type PlatformContext,
  type TenantContext,
  type WorkspaceContext,
} from './contexts';

/**
 * The request properties the authorization layer reads and writes.
 *
 * `request.auth` is written by the authentication guard, which owns sessions and belongs to
 * another module: this file only ever *reads* it, and treats its absence as
 * `UNAUTHENTICATED` rather than as an anonymous-but-allowed request. The three context
 * properties are written by `TenantGuard` / `PermissionGuard` and read by the handlers, so a
 * controller never resolves authority for itself.
 *
 * The request object is treated as `Record<string, unknown>` rather than an Express type on
 * purpose: Express' `Request` has no index signature, and widening it here with a cast is
 * exactly how an untyped field becomes a trusted one somewhere else.
 */

/** Where the authentication guard puts the verified session. */
export const AUTH_REQUEST_KEY = 'auth';

export const TENANT_CONTEXT_KEY = 'tenantContext';
export const WORKSPACE_CONTEXT_KEY = 'workspaceContext';
export const PLATFORM_CONTEXT_KEY = 'platformContext';

/** What the authentication guard guarantees once it has run. */
export interface RequestAuth {
  readonly userId: string;
  readonly sessionId: string;
  readonly authLevel: string;
  readonly csrfSecretHash: string;
}

export type RequestWithAuthorization = Record<string, unknown>;

function readString(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Reads the verified session, or refuses.
 *
 * A partially populated `auth` object is treated as no session at all: a missing `userId`
 * cannot be resolved to a caller, and inventing one would be the whole bug.
 */
export function readRequestAuth(request: RequestWithAuthorization): RequestAuth {
  const raw = request[AUTH_REQUEST_KEY];
  if (typeof raw !== 'object' || raw === null) {
    throw new UnauthenticatedError('missing_auth_context');
  }
  const auth = raw as Record<string, unknown>;
  const userId = readString(auth, 'userId');
  const sessionId = readString(auth, 'sessionId');
  if (userId === null || sessionId === null) {
    throw new UnauthenticatedError('missing_auth_context');
  }
  return {
    userId,
    sessionId,
    // Absent auth level is reported as the weakest value: it can only ever deny more.
    authLevel: readString(auth, 'authLevel') ?? 'primary',
    csrfSecretHash: readString(auth, 'csrfSecretHash') ?? '',
  };
}

export function attachTenantContext(
  request: RequestWithAuthorization,
  context: TenantContext,
): void {
  request[TENANT_CONTEXT_KEY] = context;
}

export function attachWorkspaceContext(
  request: RequestWithAuthorization,
  context: WorkspaceContext,
): void {
  request[WORKSPACE_CONTEXT_KEY] = context;
}

export function attachPlatformContext(
  request: RequestWithAuthorization,
  context: PlatformContext,
): void {
  request[PLATFORM_CONTEXT_KEY] = context;
}

export function readAttachedTenantContext(
  request: RequestWithAuthorization,
): TenantContext | undefined {
  const value = request[TENANT_CONTEXT_KEY];
  return isTenantContext(value) ? value : undefined;
}

export function readAttachedWorkspaceContext(
  request: RequestWithAuthorization,
): WorkspaceContext | undefined {
  const value = request[WORKSPACE_CONTEXT_KEY];
  return isWorkspaceContext(value) ? value : undefined;
}

export function readAttachedPlatformContext(
  request: RequestWithAuthorization,
): PlatformContext | undefined {
  const value = request[PLATFORM_CONTEXT_KEY];
  return isPlatformContext(value) ? value : undefined;
}
