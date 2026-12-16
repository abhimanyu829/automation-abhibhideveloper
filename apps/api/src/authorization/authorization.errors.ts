import {
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ApiErrorCode, ApiErrorDetail } from '@saas/contracts';

/**
 * The refusals the authorization layer raises.
 *
 * Two rules hold for every class in this file:
 *
 *  1. The message is generic and the `reason` is a machine-readable token. A refusal must
 *     not become an oracle: "your membership is suspended" and "no such tenant" are
 *     different reasons, but neither carries a tenant name, an email, or an id.
 *  2. The reason is repeated in `details`. `common/filters/exception-mapper.ts` forwards
 *     only `code`, `message` and `details` into the public error envelope and drops other
 *     top-level fields, so `details` is the field that actually reaches the client (the
 *     same reasoning as `auth/csrf.ts`).
 */

/** No verified identity reached the authorization layer. */
export type UnauthenticatedReason = 'missing_auth_context' | 'missing_actor';

/** The requested tenant cannot be used as context. Every one of these is a refusal, never a default. */
export type MembershipFailure =
  | 'invalid_tenant_id'
  | 'conflicting_tenant_selector'
  | 'no_membership'
  | 'membership_suspended'
  | 'membership_removed'
  | 'ambiguous_tenant_selection'
  | 'tenant_unverifiable';

/** The workspace is not addressable from the caller's tenant (or does not exist at all). */
export type WorkspaceNotFoundReason = 'workspace_not_found' | 'invalid_workspace_id';

/** The workspace is addressable but this caller may not act in it. */
export type WorkspaceAccessFailure =
  | 'workspace_membership_required'
  | 'workspace_membership_suspended'
  | 'workspace_membership_removed'
  | 'workspace_suspended'
  | 'workspace_selector_required'
  | 'conflicting_workspace_selector';

/**
 * Why a permission check failed.
 *
 * `unknown_permission` and `catalogue_unavailable` are distinct on purpose: the first means
 * the code asked about a key that does not exist (a bug, RBAC-168); the second means the
 * key exists but the authority behind it could not be established, so the answer is "no"
 * (RBAC-169). Both are denials, and the difference is what an operator needs to see.
 */
export type PermissionDenialReason =
  | 'unknown_permission'
  | 'catalogue_unavailable'
  | 'scope_mismatch'
  | 'workspace_context_required'
  | 'missing_permission';

/** Every reason an authorization denial may carry. */
export type AuthorizationDenialReason =
  PermissionDenialReason | 'tenant_not_active' | 'not_platform_staff' | 'context_required';

/** Actions that require a stepped-up session. Platform authority is one (ADR-015 §5). */
export type StepUpReason = 'mfa_required';

/** The catalogue and the data it describes disagree, or the catalogue could not be read. */
export type CatalogueFailureReason =
  'catalogue_unavailable' | 'unknown_role' | 'unknown_permission_key' | 'role_scope_mismatch';

/** A dependency needed to answer "may this caller do that?" was unavailable. */
export type AuthorizationUnavailableReason =
  'membership_store_unavailable' | 'workspace_store_unavailable';

const UNAUTHENTICATED: ApiErrorCode = 'UNAUTHENTICATED';
const MFA_REQUIRED: ApiErrorCode = 'MFA_REQUIRED';
const FORBIDDEN: ApiErrorCode = 'FORBIDDEN';
const MEMBERSHIP_REQUIRED: ApiErrorCode = 'MEMBERSHIP_REQUIRED';
const NOT_FOUND: ApiErrorCode = 'NOT_FOUND';
const SERVICE_UNAVAILABLE: ApiErrorCode = 'SERVICE_UNAVAILABLE';
const DEPENDENCY_UNAVAILABLE: ApiErrorCode = 'DEPENDENCY_UNAVAILABLE';

/** The body shape `mapExceptionToError` reads: `code`, `message`, and `details`. */
function refusalBody(
  code: ApiErrorCode,
  message: string,
  path: string,
  reason: string,
): { code: ApiErrorCode; message: string; reason: string; details: ApiErrorDetail[] } {
  return {
    code,
    message,
    reason,
    details: [{ path, message: reason }],
  };
}

/** No authenticated session. The auth guard sets `request.auth`; its absence is not a tenant problem. */
export class UnauthenticatedError extends UnauthorizedException {
  readonly reason: UnauthenticatedReason;

  constructor(reason: UnauthenticatedReason) {
    super(refusalBody(UNAUTHENTICATED, 'Authentication required', 'session', reason));
    this.name = 'UnauthenticatedError';
    this.reason = reason;
  }
}

/** A `platform.*` permission was requested on a session that has not completed MFA. */
export class StepUpRequiredError extends UnauthorizedException {
  readonly reason: StepUpReason = 'mfa_required';

  constructor() {
    super(refusalBody(MFA_REQUIRED, 'Additional verification required', 'session', 'mfa_required'));
    this.name = 'StepUpRequiredError';
  }
}

/** The requested tenant cannot serve as context for this caller. */
export class MembershipRequiredError extends ForbiddenException {
  readonly reason: MembershipFailure;

  constructor(reason: MembershipFailure) {
    super(refusalBody(MEMBERSHIP_REQUIRED, 'Tenant membership required', 'tenant', reason));
    this.name = 'MembershipRequiredError';
    this.reason = reason;
  }
}

/** The workspace does not exist inside the caller's tenant. Cross-tenant ids land here too, by design. */
export class WorkspaceNotFoundError extends NotFoundException {
  readonly reason: WorkspaceNotFoundReason;

  constructor(reason: WorkspaceNotFoundReason) {
    super(refusalBody(NOT_FOUND, 'Workspace not found', 'workspace', reason));
    this.name = 'WorkspaceNotFoundError';
    this.reason = reason;
  }
}

/** The workspace is addressable, but this caller may not act in it. */
export class WorkspaceAccessDeniedError extends ForbiddenException {
  readonly reason: WorkspaceAccessFailure;

  constructor(reason: WorkspaceAccessFailure) {
    super(refusalBody(FORBIDDEN, 'Access denied', 'workspace', reason));
    this.name = 'WorkspaceAccessDeniedError';
    this.reason = reason;
  }
}

/** A permission check failed. Raised only after the denial has been recorded. */
export class AuthorizationDeniedError extends ForbiddenException {
  readonly reason: AuthorizationDenialReason;

  constructor(reason: AuthorizationDenialReason) {
    super(refusalBody(FORBIDDEN, 'Access denied', 'permission', reason));
    this.name = 'AuthorizationDeniedError';
    this.reason = reason;
  }
}

/**
 * The catalogue could not be trusted.
 *
 * The service returns 503 rather than 403: this is not the caller's fault and retrying is
 * reasonable once the deployment is fixed, but the request is refused either way. Silence
 * would be worse than either — an unreadable catalogue must never degrade into "allow".
 */
export class CatalogueUnavailableError extends ServiceUnavailableException {
  readonly reason: CatalogueFailureReason;

  constructor(reason: CatalogueFailureReason) {
    super(refusalBody(SERVICE_UNAVAILABLE, 'Service temporarily unavailable', 'catalogue', reason));
    this.name = 'CatalogueUnavailableError';
    this.reason = reason;
  }
}

/** A store needed to answer the authorization question could not be read. */
export class AuthorizationUnavailableError extends ServiceUnavailableException {
  readonly reason: AuthorizationUnavailableReason;

  constructor(reason: AuthorizationUnavailableReason) {
    super(
      refusalBody(
        DEPENDENCY_UNAVAILABLE,
        'Service temporarily unavailable',
        'authorization',
        reason,
      ),
    );
    this.name = 'AuthorizationUnavailableError';
    this.reason = reason;
  }
}
