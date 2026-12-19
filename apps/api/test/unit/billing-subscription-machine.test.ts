import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import {
  isTerminalStatus,
  reduceSubscription,
  type SubscriptionMachineEvent,
  type SubscriptionMachineState,
  type SubscriptionStatus,
} from '../../src/subscriptions/subscription-machine';

const TYPES = [
  'subscription.activated',
  'subscription.charged',
  'subscription.authenticated',
  'subscription.pending',
  'subscription.halted',
  'subscription.cancelled',
  'subscription.completed',
  'subscription.updated',
] as const;

const initial = (over: Partial<SubscriptionMachineState> = {}): SubscriptionMachineState => ({
  status: 'pending',
  cancelAtPeriodEnd: false,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  pastDueSince: null,
  lastEventAt: null,
  ...over,
});

const eventArb = fc.record({
  type: fc.constantFrom(...TYPES),
  createdAtEpochS: fc.integer({ min: 1, max: 1000 }),
  providerStatus: fc.constant(null),
  currentStart: fc.integer({ min: 1, max: 1000 }),
  currentEnd: fc.integer({ min: 1, max: 2000 }),
}) as fc.Arbitrary<SubscriptionMachineEvent>;

const stateArb: fc.Arbitrary<SubscriptionMachineState> = fc.record({
  status: fc.constantFrom<SubscriptionStatus>(
    'pending',
    'active',
    'past_due',
    'canceled',
    'expired',
  ),
  cancelAtPeriodEnd: fc.boolean(),
  currentPeriodStart: fc.option(fc.integer({ min: 1, max: 1000 }), { nil: null }),
  currentPeriodEnd: fc.option(fc.integer({ min: 1, max: 2000 }), { nil: null }),
  pastDueSince: fc.option(fc.integer({ min: 1, max: 1000 }), { nil: null }),
  lastEventAt: fc.option(fc.integer({ min: 1, max: 1000 }), { nil: null }),
});

const runs = { numRuns: 200 };

describe('subscription machine', () => {
  // **Property 11: Subscription state machine**
  // **Validates: Requirements 8.1, 8.2, 8.3, 8.4, 8.5, 8.8**
  it('Property 11: transitions follow Requirement 8 for in-order events', async () => {
    await fc.assert(
      fc.property(stateArb, eventArb, (s, e) => {
        fc.pre(!isTerminalStatus(s.status));
        const fresh = { ...s, lastEventAt: Math.min(s.lastEventAt ?? 0, e.createdAtEpochS) };
        const out = reduceSubscription(fresh, e).state;
        switch (e.type) {
          case 'subscription.activated':
          case 'subscription.charged':
            expect(out.status).toBe('active');
            expect(out.pastDueSince).toBeNull();
            break;
          case 'subscription.authenticated':
            expect(out.status).toBe(fresh.status);
            break;
          case 'subscription.pending':
          case 'subscription.halted':
            if (fresh.status === 'active' && e.createdAtEpochS <= (fresh.lastEventAt ?? -1)) break;
            expect(out.status).toBe('past_due');
            expect(out.pastDueSince).toBe(fresh.pastDueSince ?? e.createdAtEpochS);
            break;
          case 'subscription.cancelled':
            expect(out.status).toBe('canceled');
            expect(out.cancelAtPeriodEnd).toBe(false);
            break;
          case 'subscription.completed':
            expect(out.status).toBe('expired');
            break;
          default:
            expect(out).toEqual(fresh);
        }
      }),
      runs,
    );
  });

  it('Property 11: terminal states are absorbing over arbitrary sequences', async () => {
    await fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 30 }), (events) => {
        let s = initial();
        let terminal: SubscriptionStatus | null = null;
        for (const e of events) {
          s = reduceSubscription(s, e).state;
          if (terminal) expect(s.status).toBe(terminal);
          else if (isTerminalStatus(s.status)) terminal = s.status;
        }
      }),
      runs,
    );
  });

  it('flags stale active -> past_due for reconciliation without changing state', async () => {
    const s = initial({ status: 'active', lastEventAt: 100 });
    const r = reduceSubscription(s, { type: 'subscription.halted', createdAtEpochS: 50 });
    expect(r.needsProviderReconciliation).toBe(true);
    expect(r.state).toBe(s);
  });

  // **Property 12: Event reordering converges and periods only move forward**
  // **Validates: Requirements 8.9, 9.5**
  it('Property 12: any delivery order converges to creation-time order', async () => {
    const distinct = fc
      .uniqueArray(fc.integer({ min: 1, max: 1000 }), { minLength: 1, maxLength: 8 })
      .chain((times) =>
        fc.tuple(
          ...times.map((t) =>
            eventArb.map((e) => ({ ...e, createdAtEpochS: t }) as SubscriptionMachineEvent),
          ),
        ),
      )
      // Razorpay never emits both cancelled and completed for one subscription.
      .filter(
        (events) =>
          events.filter(
            (e) => e.type === 'subscription.cancelled' || e.type === 'subscription.completed',
          ).length <= 1,
      );
    await fc.assert(
      fc.property(distinct, fc.integer(), (events, seed) => {
        const fold = (list: SubscriptionMachineEvent[]) =>
          list.reduce((s, e) => reduceSubscription(s, e).state, initial());
        const ordered = fold([...events].sort((a, b) => a.createdAtEpochS - b.createdAtEpochS));
        const shuffled = [...events]
          .map((e, i) => ({ e, k: Math.imul(seed ^ (i + 1), 2654435761) >>> 0 }))
          .sort((a, b) => a.k - b.k)
          .map((x) => x.e);
        expect(fold(shuffled).status).toBe(ordered.status);
      }),
      runs,
    );
  });

  it('Property 12: stored period end is non-decreasing', async () => {
    await fc.assert(
      fc.property(fc.array(eventArb, { maxLength: 30 }), (events) => {
        let s = initial();
        let prev = -Infinity;
        for (const e of events) {
          s = reduceSubscription(s, e).state;
          if (s.currentPeriodEnd !== null) {
            expect(s.currentPeriodEnd).toBeGreaterThanOrEqual(prev);
            prev = s.currentPeriodEnd;
          }
        }
      }),
      runs,
    );
  });
});
