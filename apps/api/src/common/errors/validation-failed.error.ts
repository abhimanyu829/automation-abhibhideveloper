import { BadRequestException } from '@nestjs/common';
import type { ApiErrorDetail } from '@saas/contracts';

/**
 * Raised when an inbound payload fails schema validation.
 *
 * Extends Nest's BadRequestException so the framework's status mapping still
 * applies, while carrying structured, client-safe `details` for the error
 * envelope. Message text never includes the rejected input value.
 */
export class ValidationFailedError extends BadRequestException {
  readonly details: readonly ApiErrorDetail[];

  constructor(details: readonly ApiErrorDetail[]) {
    super({
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed',
      details,
    });
    this.name = 'ValidationFailedError';
    this.details = details;
  }
}
