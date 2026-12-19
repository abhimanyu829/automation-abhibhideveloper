import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';

/**
 * Quota refusals. Messages are fixed and carry no limit, usage figure, or store detail, so a refusal
 * cannot be used to read another number out of the platform.
 */

/** The reservation would take the tenant past its token allowance for the period. */
export class QuotaExceededError extends ForbiddenException {
  constructor() {
    super({
      code: 'QUOTA_EXCEEDED',
      message: 'The usage quota for the current period has been reached',
    });
    this.name = 'QuotaExceededError';
  }
}

/** The quota store could not be read or written, so the request is refused (fail closed). */
export class QuotaUnavailableError extends ServiceUnavailableException {
  constructor() {
    super({
      code: 'QUOTA_UNAVAILABLE',
      message: 'Usage quota is temporarily unavailable',
    });
    this.name = 'QuotaUnavailableError';
  }
}
