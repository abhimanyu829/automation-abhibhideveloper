import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { ApiErrorCode, ApiErrorDetail } from '@saas/contracts';

/**
 * The plan catalogue's refusals.
 *
 * Same rules as the template slice: the message is a fixed string and the machine-readable token
 * lives in `code` / `reason` / `details`, so a refusal is never an oracle and never echoes input.
 */

function refusalBody(
  code: ApiErrorCode,
  message: string,
  path: string,
  reason: string,
  details?: readonly ApiErrorDetail[],
): { code: ApiErrorCode; message: string; reason: string; details: ApiErrorDetail[] } {
  return {
    code,
    message,
    reason,
    details: details === undefined ? [{ path, message: reason }] : [...details],
  };
}

/** No plan, or no version of the plan, answers to this identifier. */
export class PlanNotFoundError extends NotFoundException {
  constructor() {
    super(refusalBody('PLAN_NOT_FOUND', 'Plan not found', 'plan', 'plan_not_found'));
    this.name = 'PlanNotFoundError';
  }
}

/**
 * A published (or superseded) version cannot be changed.
 *
 * The remedy is named in the message: edit by creating a new draft from the published version.
 */
export class PlanVersionImmutableError extends ConflictException {
  constructor() {
    super(
      refusalBody(
        'PLAN_VERSION_IMMUTABLE',
        'A published plan version cannot be changed; create a new draft version instead',
        'version',
        'plan_version_immutable',
      ),
    );
    this.name = 'PlanVersionImmutableError';
  }
}

/** The plan definition failed validation. `fields` are field paths, never submitted values. */
export class PlanDefinitionInvalidError extends BadRequestException {
  constructor(fields: readonly string[]) {
    super(
      refusalBody(
        'VALIDATION_ERROR',
        'The plan definition is not valid',
        'plan',
        'plan_definition_invalid',
        fields.slice(0, 50).map((path) => ({ path, message: 'invalid' })),
      ),
    );
    this.name = 'PlanDefinitionInvalidError';
  }
}

/** The slug is already used by another plan. */
export class PlanSlugTakenError extends ConflictException {
  constructor() {
    super(
      refusalBody('CONFLICT', 'That slug is already in use by another plan', 'slug', 'slug_taken'),
    );
    this.name = 'PlanSlugTakenError';
  }
}

/** A state change the plan or version cannot make from where it is (for example archive twice). */
export class PlanInvalidTransitionError extends ConflictException {
  constructor(reason: string) {
    super(
      refusalBody(
        'INVALID_STATUS_TRANSITION',
        'The plan cannot move to that state from its current state',
        'status',
        reason,
      ),
    );
    this.name = 'PlanInvalidTransitionError';
  }
}

/** A catalogue write affected no row (the database dropped it under FORCE ROW LEVEL SECURITY). */
export function assertPlanWritten(rowCount: number | null | undefined): void {
  if ((rowCount ?? 0) !== 1) {
    throw new ServiceUnavailableException({
      code: 'DEPENDENCY_UNAVAILABLE' as ApiErrorCode,
      message: 'The plan change could not be stored',
      reason: 'plan_write_refused',
      details: [{ path: 'plan', message: 'plan_write_refused' }],
    });
  }
}
