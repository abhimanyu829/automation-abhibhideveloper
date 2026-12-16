import { ConflictException, GoneException, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import type { ApiErrorCode, ApiErrorDetail } from '@saas/contracts';

/**
 * The refusals the invitation slice raises.
 *
 * Same two rules as `tenancy/tenancy.errors.ts` and `authorization/authorization.errors.ts`:
 *
 *  1. The message is generic and the `reason` is a machine-readable token, repeated in
 *     `details` because that is the only structured field `common/filters/exception-mapper.ts`
 *     forwards to a client. No refusal carries an address, a tenant name, or a token.
 *  2. The *status* is chosen so it can only be read one way:
 *
 *     - **404** — the presented token names nothing this caller may see. An unknown token,
 *       an invitation addressed to somebody else's address, and an invitation belonging to
 *       another tenant all answer identically. That is what keeps the endpoint from becoming
 *       an oracle for "does this tenant exist" or "is this address invited somewhere".
 *     - **410** — the token is real *and* this caller's own, but it is no longer usable:
 *       expired, revoked, or already accepted. The holder of the token already knows the
 *       invitation existed, so naming the state leaks nothing and lets a UI explain itself.
 *     - **409** — the invitation is fine and the *target* cannot receive it (already a live
 *       member, or a membership this flow may not overwrite).
 *     - **503** — the store dropped a write, or a row holds a state this build cannot read.
 *
 * `INVITATION_INVALID` is the catalogue code for a one-time invitation token that cannot be
 * honoured; it is deliberately not `VALIDATION_ERROR`, because the token is well-formed.
 */

/** Why an invitation could not be read at all. One reason, because one answer covers all. */
export type InvitationMissingReason = 'invitation_not_found';

/** Why an invitation exists but cannot be honoured by the caller holding it. */
export type InvitationUnusableReason =
  | 'invitation_expired'
  | 'invitation_revoked'
  | 'invitation_accepted'
  | 'membership_suspended'
  /** The tenant or workspace the invitation names is suspended or archived. */
  | 'target_not_active';

/** Why the platform could not perform the write an invitation asked for. */
export type InvitationStoreReason =
  | 'invitation_write_refused'
  | 'unreadable_state'
  | 'scope_not_applied';

const NOT_FOUND: ApiErrorCode = 'NOT_FOUND';
const INVITATION_INVALID: ApiErrorCode = 'INVITATION_INVALID';
const CONFLICT: ApiErrorCode = 'CONFLICT';
const DEPENDENCY_UNAVAILABLE: ApiErrorCode = 'DEPENDENCY_UNAVAILABLE';

/** The body shape `mapExceptionToError` reads: `code`, `message` and `details`. */
function refusalBody(
  code: ApiErrorCode,
  message: string,
  path: string,
  reason: string,
): { code: ApiErrorCode; message: string; reason: string; details: ApiErrorDetail[] } {
  return { code, message, reason, details: [{ path, message: reason }] };
}

/**
 * The token names no invitation this caller may read.
 *
 * Deliberately a single reason and a single answer for "unknown", "addressed to somebody
 * else" and "in another tenant": the RLS select policy on `invitations` already hides the
 * others, and distinguishing them in the response would rebuild the oracle the policy
 * removes.
 */
export class InvitationNotFoundError extends NotFoundException {
  readonly reason: InvitationMissingReason;

  constructor(reason: InvitationMissingReason = 'invitation_not_found') {
    super(refusalBody(NOT_FOUND, 'That invitation is not available', 'invitation', reason));
    this.name = 'InvitationNotFoundError';
    this.reason = reason;
  }
}

/** The invitation is real and addressed to this caller, but its state forbids acceptance. */
export class InvitationUnusableError extends GoneException {
  readonly reason: InvitationUnusableReason;

  constructor(reason: InvitationUnusableReason) {
    super(
      refusalBody(
        INVITATION_INVALID,
        'That invitation can no longer be accepted',
        'invitation',
        reason,
      ),
    );
    this.name = 'InvitationUnusableError';
    this.reason = reason;
  }
}

/**
 * The target of the invitation is already in the state the invitation would create.
 *
 * Reachable only for a caller who can already see that fact: an administrator inviting into
 * their own tenant or workspace holds the matching `*.members.read` permission, so "already
 * a member" tells them nothing they could not read. It is still a conflict rather than a
 * success, because no invitation was created and none was mailed.
 */
export class InvitationTargetExistsError extends ConflictException {
  readonly reason: 'membership_exists';

  constructor(reason: 'membership_exists' = 'membership_exists') {
    super(
      refusalBody(
        CONFLICT,
        'That account is already a member here',
        'membership',
        reason,
      ),
    );
    this.name = 'InvitationTargetExistsError';
    this.reason = reason;
  }
}

/**
 * The store could not honour the operation.
 *
 * Both shapes are 503 for the same reason as the tenancy slice: the caller did nothing
 * wrong and no state changed. Under `FORCE ROW LEVEL SECURITY` a write with no permissive
 * policy reports `rowCount 0` instead of raising, so a service that ignored `rowCount`
 * would report success for a row the database dropped.
 */
export class InvitationUnavailableError extends ServiceUnavailableException {
  readonly reason: InvitationStoreReason;

  constructor(reason: InvitationStoreReason) {
    super(
      refusalBody(DEPENDENCY_UNAVAILABLE, 'Service temporarily unavailable', 'invitation', reason),
    );
    this.name = 'InvitationUnavailableError';
    this.reason = reason;
  }
}
