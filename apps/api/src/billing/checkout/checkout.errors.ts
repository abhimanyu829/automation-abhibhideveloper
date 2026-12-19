import { ConflictException } from '@nestjs/common';
import type { ApiErrorCode } from '@saas/contracts';

/**
 * Checkout refusals. Fixed messages; the machine-readable token is `code` / `reason`, and nothing
 * the caller submitted is echoed back.
 */

function refusalBody(
  code: ApiErrorCode,
  message: string,
  reason: string,
): {
  code: ApiErrorCode;
  message: string;
  reason: string;
  details: Array<{ path: string; message: string }>;
} {
  return { code, message, reason, details: [{ path: 'priceId', message: reason }] };
}

/** The idempotency key already belongs to a checkout for a different price. */
export class IdempotencyKeyReusedError extends ConflictException {
  constructor() {
    super({
      code: 'CONFLICT' as ApiErrorCode,
      message: 'That idempotency key was already used for a different checkout',
      reason: 'idempotency_key_reused',
      details: [{ path: 'idempotencyKey', message: 'idempotency_key_reused' }],
    });
    this.name = 'IdempotencyKeyReusedError';
  }
}

/** Another request with the same key is still talking to the provider. */
export class CheckoutInProgressError extends ConflictException {
  constructor() {
    super({
      code: 'CONFLICT' as ApiErrorCode,
      message: 'A checkout with that idempotency key is still in progress',
      reason: 'checkout_in_progress',
      details: [{ path: 'idempotencyKey', message: 'checkout_in_progress' }],
    });
    this.name = 'CheckoutInProgressError';
  }
}

/** The price is not a published, non-archived price (Requirement 5.1). */
export class PriceNotPurchasableError extends ConflictException {
  constructor() {
    super(
      refusalBody(
        'PRICE_NOT_PURCHASABLE',
        'That price is not available for purchase',
        'price_not_purchasable',
      ),
    );
    this.name = 'PriceNotPurchasableError';
  }
}

/** The tenant already has a pending, active or past-due subscription (Requirement 5.4). */
export class SubscriptionExistsError extends ConflictException {
  constructor() {
    super(
      refusalBody(
        'SUBSCRIPTION_EXISTS',
        'This workspace already has a subscription in progress or active',
        'subscription_exists',
      ),
    );
    this.name = 'SubscriptionExistsError';
  }
}
