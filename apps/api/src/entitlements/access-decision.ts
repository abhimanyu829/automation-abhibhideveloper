import type { EntitlementDecisionCode, SubscriptionStatus } from '@saas/contracts';

const DAY_MS = 86_400_000;

export interface AccessDecisionInput {
  status: SubscriptionStatus;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: Date | null;
  pastDueSince: Date | null;
  now: Date;
  graceDays: number;
}

export interface AccessDecision {
  allowed: boolean;
  code: Extract<
    EntitlementDecisionCode,
    | 'allowed'
    | 'subscription_pending'
    | 'subscription_inactive'
    | 'past_due_grace_expired'
    | 'period_ended'
  >;
  /** ISO time after which access ends, or null when not applicable. */
  validUntil: string | null;
}

const validTime = (d: Date | null): number | null => {
  if (!d) return null;
  const t = d.getTime();
  return Number.isFinite(t) ? t : null;
};

const deny = (code: AccessDecision['code']): AccessDecision => ({
  allowed: false,
  code,
  validUntil: null,
});

/**
 * Pure access rule. Fails closed on missing/invalid period data or grace.
 * Requirements 11.2, 11.3, 11.4, 11.5.
 */
export function accessDecision(input: AccessDecisionInput): AccessDecision {
  const now = input.now.getTime();
  const graceMs =
    Number.isFinite(input.graceDays) && input.graceDays >= 0 ? input.graceDays * DAY_MS : null;
  if (!Number.isFinite(now)) return deny('subscription_inactive');

  switch (input.status) {
    case 'pending':
      return deny('subscription_pending');
    case 'canceled':
    case 'expired':
      return deny('subscription_inactive');
    case 'active': {
      const end = validTime(input.currentPeriodEnd);
      if (end === null) return deny('period_ended');
      if (input.cancelAtPeriodEnd) {
        return now < end
          ? { allowed: true, code: 'allowed', validUntil: new Date(end).toISOString() }
          : deny('period_ended');
      }
      if (graceMs === null) return deny('period_ended');
      const limit = end + graceMs;
      return now <= limit
        ? { allowed: true, code: 'allowed', validUntil: new Date(limit).toISOString() }
        : deny('period_ended');
    }
    case 'past_due': {
      const since = validTime(input.pastDueSince);
      if (since === null || graceMs === null) return deny('past_due_grace_expired');
      const limit = since + graceMs;
      return now < limit
        ? { allowed: true, code: 'allowed', validUntil: new Date(limit).toISOString() }
        : deny('past_due_grace_expired');
    }
    default:
      return deny('subscription_inactive');
  }
}
