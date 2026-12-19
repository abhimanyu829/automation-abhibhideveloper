import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { ApiErrorCode } from '@saas/contracts';

/** Foreign or unknown tenant/workspace. Identical for both so existence is not revealed. */
export class UsageTargetNotFoundError extends NotFoundException {
  constructor() {
    super({
      code: 'NOT_FOUND' as ApiErrorCode,
      message: 'Usage target not found',
      reason: 'usage_target_not_found',
      details: [{ path: 'target', message: 'usage_target_not_found' }],
    });
    this.name = 'UsageTargetNotFoundError';
  }
}

/** The staff date window is reversed or longer than 366 days. */
export class UsageRangeInvalidError extends BadRequestException {
  constructor() {
    super({
      code: 'VALIDATION_ERROR' as ApiErrorCode,
      message: 'The usage range is not valid',
      reason: 'usage_range_invalid',
      details: [{ path: 'from', message: 'usage_range_invalid' }],
    });
    this.name = 'UsageRangeInvalidError';
  }
}
