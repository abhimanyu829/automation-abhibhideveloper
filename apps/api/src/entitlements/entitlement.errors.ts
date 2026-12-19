import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { EntitlementDecision } from '@saas/contracts';

/**
 * Entitlement refusals. The message is fixed; the denial code is the machine-readable token and is
 * repeated in `details`, because only `code`, `message` and `details` reach the public envelope.
 */
function body(decision: EntitlementDecision): {
  code: 'ENTITLEMENT_DENIED';
  message: string;
  reason: string;
  details: Array<{ path: string; message: string }>;
} {
  return {
    code: 'ENTITLEMENT_DENIED',
    message: 'The current plan does not allow this action',
    reason: decision.code,
    details: [{ path: decision.capability, message: decision.code }],
  };
}

/** The plan, subscription state or a limit refuses the action. */
export class EntitlementDeniedError extends ForbiddenException {
  constructor(readonly decision: EntitlementDecision) {
    super(body(decision));
    this.name = 'EntitlementDeniedError';
  }
}

/** Entitlement state could not be read, so the action is refused (fail closed). */
export class EntitlementUnavailableError extends ServiceUnavailableException {
  constructor(readonly decision: EntitlementDecision) {
    super(body(decision));
    this.name = 'EntitlementUnavailableError';
  }
}

/** Throws the typed error matching a denied decision. */
export function throwForDecision(decision: EntitlementDecision): never {
  throw decision.code === 'entitlement_unavailable'
    ? new EntitlementUnavailableError(decision)
    : new EntitlementDeniedError(decision);
}
