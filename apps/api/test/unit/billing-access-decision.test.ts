import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { SUBSCRIPTION_STATUSES, ENTITLEMENT_DECISION_CODES } from '@saas/contracts';
import { accessDecision } from '../../src/entitlements/access-decision';

const DAY = 86_400_000;
const BASE = Date.UTC(2025, 0, 1);
const timeArb = fc.integer({ min: 0, max: 120 * DAY }).map((o) => new Date(BASE + o));
const inputArb = fc.record({
  status: fc.constantFrom(...SUBSCRIPTION_STATUSES),
  cancelAtPeriodEnd: fc.boolean(),
  currentPeriodEnd: timeArb,
  pastDueSince: timeArb,
  now: timeArb,
  graceDays: fc.integer({ min: 0, max: 30 }),
});

describe('accessDecision', () => {
  /**
   * **Property 16: Access decision**
   * **Validates: Requirements 11.2, 11.3, 11.4, 11.5**
   */
  it('allows iff the documented rule holds, with stable denial codes', async () => {
    await fc.assert(
      fc.property(inputArb, (i) => {
        const grace = i.graceDays * DAY;
        const now = i.now.getTime();
        const end = i.currentPeriodEnd.getTime();
        const since = i.pastDueSince.getTime();
        const expected =
          (i.status === 'active' && !i.cancelAtPeriodEnd && now <= end + grace) ||
          (i.status === 'active' && i.cancelAtPeriodEnd && now < end) ||
          (i.status === 'past_due' && now < since + grace);
        const d = accessDecision(i);
        expect(d.allowed).toBe(expected);
        expect(ENTITLEMENT_DECISION_CODES).toContain(d.code);
        if (expected) {
          expect(d.code).toBe('allowed');
          expect(d.validUntil).not.toBeNull();
        } else {
          expect(d.code).not.toBe('allowed');
          if (i.status === 'pending') expect(d.code).toBe('subscription_pending');
          if (i.status === 'canceled' || i.status === 'expired') {
            expect(d.code).toBe('subscription_inactive');
          }
          if (i.status === 'past_due') expect(d.code).toBe('past_due_grace_expired');
          if (i.status === 'active') expect(d.code).toBe('period_ended');
        }
      }),
      { numRuns: 200 },
    );
  });

  it('fails closed when period data is missing', () => {
    const base = { cancelAtPeriodEnd: false, now: new Date(BASE), graceDays: 3 };
    expect(
      accessDecision({ ...base, status: 'active', currentPeriodEnd: null, pastDueSince: null }),
    ).toMatchObject({ allowed: false, code: 'period_ended' });
    expect(
      accessDecision({ ...base, status: 'past_due', currentPeriodEnd: null, pastDueSince: null }),
    ).toMatchObject({ allowed: false, code: 'past_due_grace_expired' });
  });
});
