import { ConflictException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { ApiErrorCode, ApiErrorDetail } from '@saas/contracts';

/**
 * The refusals the tenancy slice raises.
 *
 * Same two rules as `authorization/authorization.errors.ts`, for the same reasons:
 *
 *  1. The message is generic and the `reason` is a machine-readable token. A refusal must not
 *     become an oracle — "that slug belongs to another tenant" and "that tenant does not
 *     exist" are different reasons, but neither carries a tenant name, an email, or an id the
 *     caller did not already supply.
 *  2. The reason is repeated in `details`. `common/filters/exception-mapper.ts` forwards only
 *     `code`, `message` and `details` into the public error envelope and drops other top-level
 *     fields, so `details` is the field that actually reaches the client.
 *
 * Why these live here rather than reusing authorization's classes: the authorization layer's
 * reason unions are closed and describe *authority* (`no_membership`, `missing_permission`).
 * These describe *state* (the last owner, an archived workspace, a status that cannot move
 * that way), which is a different question with a different answer to the client.
 */

/** Why a tenant-scoped operation was refused for a reason other than authority. */
export type TenantRefusalReason =
  | 'tenant_not_found'
  | 'member_not_found'
  | 'membership_exists'
  | 'slug_taken'
  | 'invalid_status_transition'
  | 'last_owner_required'
  | 'target_not_tenant_member';

/** Why a workspace-scoped operation was refused for a reason other than authority. */
export type WorkspaceRefusalReason =
  | 'workspace_not_found'
  | 'workspace_archived'
  | 'member_not_found'
  | 'membership_exists'
  | 'slug_taken'
  | 'invalid_status_transition'
  | 'target_not_tenant_member';

/** Why a write the platform attempted was refused by the store itself. */
export type TenancyStoreReason =
  | 'tenant_write_refused'
  | 'membership_write_refused'
  | 'workspace_write_refused'
  | 'binding_write_refused'
  | 'unreadable_state';

/** Why the automation binding refused a value (ADR-012 §6). */
export type AutomationBindingRefusalReason =
  'state_not_unprovisioned' | 'project_reference_forbidden';

const NOT_FOUND: ApiErrorCode = 'NOT_FOUND';
const CONFLICT: ApiErrorCode = 'CONFLICT';
const LAST_OWNER_REQUIRED: ApiErrorCode = 'LAST_OWNER_REQUIRED';
const WORKSPACE_ARCHIVED: ApiErrorCode = 'WORKSPACE_ARCHIVED';
const INVALID_STATUS_TRANSITION: ApiErrorCode = 'INVALID_STATUS_TRANSITION';
const AUTOMATION_BINDING_LOCKED: ApiErrorCode = 'AUTOMATION_BINDING_LOCKED';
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

/** The tenant is not addressable by this caller: it does not exist, or no membership does. */
export class TenantNotFoundError extends NotFoundException {
  readonly reason: TenantRefusalReason;

  constructor(reason: TenantRefusalReason) {
    super(refusalBody(NOT_FOUND, 'Tenant not found', 'tenant', reason));
    this.name = 'TenantNotFoundError';
    this.reason = reason;
  }
}

/** The membership row a route names does not exist, or is no longer a live membership. */
export class MemberNotFoundError extends NotFoundException {
  readonly reason: TenantRefusalReason | WorkspaceRefusalReason;

  constructor(reason: TenantRefusalReason | WorkspaceRefusalReason) {
    super(refusalBody(NOT_FOUND, 'Membership not found', 'membership', reason));
    this.name = 'MemberNotFoundError';
    this.reason = reason;
  }
}

/**
 * The workspace is not addressable from this tenant (a foreign or unknown id lands here).
 *
 * Deliberately a distinct class from `authorization/authorization.errors.ts`'s
 * `WorkspaceNotFoundError`: that one is raised by the guards while resolving context, this one
 * by the service while reading the resource. They answer with the same status and code, so a
 * client cannot tell which layer refused — which is exactly the point.
 */
export class TenancyWorkspaceNotFoundError extends NotFoundException {
  readonly reason: WorkspaceRefusalReason;

  constructor(reason: WorkspaceRefusalReason) {
    super(refusalBody(NOT_FOUND, 'Workspace not found', 'workspace', reason));
    this.name = 'TenancyWorkspaceNotFoundError';
    this.reason = reason;
  }
}

/** A membership already exists for that user, so adding one is not the operation to perform. */
export class MembershipExistsError extends ConflictException {
  readonly reason: TenantRefusalReason | WorkspaceRefusalReason;

  constructor(reason: 'membership_exists') {
    super(refusalBody(CONFLICT, 'Membership already exists', 'membership', reason));
    this.name = 'MembershipExistsError';
    this.reason = reason;
  }
}

/**
 * The requested slug is already in use.
 *
 * Only reached for a slug the *client* supplied: a derived slug is disambiguated instead, so
 * this never becomes a way to discover another tenant's handle. For an explicit slug the
 * client already knows the value it sent, so echoing "taken" tells it nothing new.
 */
export class SlugTakenError extends ConflictException {
  readonly reason: TenantRefusalReason | WorkspaceRefusalReason;

  constructor(reason: 'slug_taken') {
    super(refusalBody(CONFLICT, 'That URL handle is already in use', 'slug', reason));
    this.name = 'SlugTakenError';
    this.reason = reason;
  }
}

/** The resource exists, but not in a state from which this change is meaningful. */
export class InvalidStatusTransitionError extends ConflictException {
  readonly reason: 'invalid_status_transition';

  constructor(reason: 'invalid_status_transition') {
    super(
      refusalBody(
        INVALID_STATUS_TRANSITION,
        'That change is not allowed from the current state',
        'status',
        reason,
      ),
    );
    this.name = 'InvalidStatusTransitionError';
    this.reason = reason;
  }
}

/**
 * The final owner cannot be removed, demoted or suspended.
 *
 * Ownership *transfer* is the separate, audited flow this class does not cover — see
 * `OwnershipTransferRefusedError` below. This one keeps the last owner immovable.
 */
export class LastOwnerRequiredError extends ConflictException {
  readonly reason: 'last_owner_required';

  constructor(reason: 'last_owner_required') {
    super(
      refusalBody(
        LAST_OWNER_REQUIRED,
        'A tenant must keep at least one active owner',
        'membership',
        reason,
      ),
    );
    this.name = 'LastOwnerRequiredError';
    this.reason = reason;
  }
}

/** Why an ownership transfer was refused for a reason other than authority. */
export type OwnershipTransferRefusalReason =
  | 'transfer_to_self'
  | 'recipient_not_active'
  | 'recipient_already_owner'
  | 'caller_not_owner';

/**
 * An ownership transfer was refused for a reason that is not the caller's authority.
 *
 * `tenant.ownership.transfer` is owner-only, so an unauthorized caller is stopped by the guard
 * before reaching this code. What remains is a request that is *authorized* but not
 * *meaningful*: handing the tenant to yourself, to somebody who is not an active verified
 * member, or to somebody who already owns it. Each conflicts with the current state, so it is
 * a 409 rather than a 403.
 */
export class OwnershipTransferRefusedError extends ConflictException {
  readonly reason: OwnershipTransferRefusalReason;

  constructor(reason: OwnershipTransferRefusalReason) {
    super(refusalBody(CONFLICT, 'That ownership transfer is not allowed', 'recipient', reason));
    this.name = 'OwnershipTransferRefusedError';
    this.reason = reason;
  }
}

/**
 * An archived workspace refuses privileged changes.
 *
 * Archiving is reversible and keeps rows, memberships and history (ADR-012 §3), so the state
 * is readable — but writing to it would be a change nobody made against live data. Restoring
 * is the documented way back, which is why `restore` does not raise this.
 */
export class WorkspaceArchivedError extends ConflictException {
  readonly reason: 'workspace_archived';

  constructor(reason: 'workspace_archived') {
    super(
      refusalBody(
        WORKSPACE_ARCHIVED,
        'This workspace is archived; restore it before changing it',
        'workspace',
        reason,
      ),
    );
    this.name = 'WorkspaceArchivedError';
    this.reason = reason;
  }
}

/** The target of a workspace membership needs a live tenant membership first (ADR-012 §1). */
export class TargetNotTenantMemberError extends ConflictException {
  readonly reason: 'target_not_tenant_member';

  constructor(reason: 'target_not_tenant_member') {
    super(
      refusalBody(
        CONFLICT,
        'That account is not an active member of this tenant',
        'membership',
        reason,
      ),
    );
    this.name = 'TargetNotTenantMemberError';
    this.reason = reason;
  }
}

/**
 * The store could not honour the operation.
 *
 * Two shapes of failure land here, and both are 503 for the same reason — the caller did
 * nothing wrong and the state did not change:
 *
 *  - a write the platform performed that the database dropped. Under `FORCE ROW LEVEL
 *    SECURITY` an insert with no permissive policy reports zero rows rather than raising, so
 *    the service translates `rowCount 0` into this refusal. It is never treated as success.
 *  - a row whose state this build cannot interpret (a status or role outside the catalogue).
 *    Refusing is the only reading that cannot widen the stored intent.
 */
export class TenancyUnavailableError extends ServiceUnavailableException {
  readonly reason: TenancyStoreReason;

  constructor(reason: TenancyStoreReason) {
    super(
      refusalBody(DEPENDENCY_UNAVAILABLE, 'Service temporarily unavailable', 'tenancy', reason),
    );
    this.name = 'TenancyUnavailableError';
    this.reason = reason;
  }
}

/** The automation binding was asked to record something Phase 4 cannot represent. */
export class AutomationBindingLockedError extends ConflictException {
  readonly reason: AutomationBindingRefusalReason;

  constructor(reason: AutomationBindingRefusalReason) {
    super(
      refusalBody(
        AUTOMATION_BINDING_LOCKED,
        'An automation environment is not available yet',
        'automationBinding',
        reason,
      ),
    );
    this.name = 'AutomationBindingLockedError';
    this.reason = reason;
  }
}
