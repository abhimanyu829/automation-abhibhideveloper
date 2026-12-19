import { ConflictException, NotFoundException } from '@nestjs/common';
import type { ApiErrorCode } from '@saas/contracts';

/** Subscription refusals. Fixed messages; nothing the caller submitted is echoed back. */

/** No subscription of this tenant answers to the identifier (also used for another tenant's row). */
export class SubscriptionNotFoundError extends NotFoundException {
  constructor() {
    super({
      code: 'NOT_FOUND' as ApiErrorCode,
      message: 'Subscription not found',
      reason: 'subscription_not_found',
      details: [{ path: 'subscription', message: 'subscription_not_found' }],
    });
    this.name = 'SubscriptionNotFoundError';
  }
}

/** Only an active subscription can be cancelled at period end. */
export class SubscriptionNotCancellableError extends ConflictException {
  constructor() {
    super({
      code: 'INVALID_STATUS_TRANSITION' as ApiErrorCode,
      message: 'Only an active subscription can be cancelled',
      reason: 'subscription_not_active',
      details: [{ path: 'status', message: 'subscription_not_active' }],
    });
    this.name = 'SubscriptionNotCancellableError';
  }
}
