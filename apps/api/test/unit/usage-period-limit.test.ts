import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { isInPeriod, resolvePeriod } from '../../src/usage/period';
import { limitState } from '../../src/usage/limit-state';

const instantArb = fc.date({
  min: new Date('1971-01-01T00:00:00.000Z'),
  max: new Date('2200-12-31T23:59:59.999Z'),
  noInvalidDate: true,
});

function withTz<T>(tz: string, fn: () => T): T {
  const previous = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

describe('usage period', () => {
  it('Property 1: Period boundaries are half-open and UTC', async () => {
    // **Property 1: Period boundaries are half-open and UTC**
    // **Validates: Requirements 1.3, 1.4**
    await fc.assert(
      fc.property(
        instantArb,
        fc.constantFrom('UTC', 'America/Los_Angeles', 'Asia/Kolkata', 'Pacific/Kiritimati'),
        (now, tz) => {
          const p = withTz(tz, () => resolvePeriod(null, now));
          const baseline = withTz('UTC', () => resolvePeriod(null, now));
          expect(p.start.getTime()).toBe(baseline.start.getTime());
          expect(p.end.getTime()).toBe(baseline.end.getTime());
          expect(p.source).toBe('calendar_month');
          expect(p.start.getTime()).toBe(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
          expect(p.end.getTime()).toBe(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
          // half-open: start in, last ms in, end out, just before start out
          expect(isInPeriod(p.start, p)).toBe(true);
          expect(isInPeriod(new Date(p.end.getTime() - 1), p)).toBe(true);
          expect(isInPeriod(p.end, p)).toBe(false);
          expect(isInPeriod(new Date(p.start.getTime() - 1), p)).toBe(false);
          expect(isInPeriod(now, p)).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('uses the subscription period when present', async () => {
    await fc.assert(
      fc.property(instantArb, fc.integer({ min: 1, max: 10_000_000_000 }), (start, len) => {
        const sub = { start, end: new Date(start.getTime() + len) };
        const p = resolvePeriod(sub, start);
        expect(p.source).toBe('subscription');
        expect(p.start.getTime()).toBe(sub.start.getTime());
        expect(p.end.getTime()).toBe(sub.end.getTime());
        expect(isInPeriod(sub.end, p)).toBe(false);
        expect(isInPeriod(sub.start, p)).toBe(true);
      }),
      { numRuns: 100 },
    );
  });
});

describe('limit state', () => {
  const big = fc.bigInt({ min: 0n, max: 10n ** 18n });

  it('Property 2: Limit state is monotonic and exact', async () => {
    // **Property 2: Limit state is monotonic and exact**
    // **Validates: Requirements 3.1, 3.2, 3.3**
    const rank = { within_limit: 0, near_limit: 1, limit_reached: 2 } as const;
    await fc.assert(
      fc.property(big, big, big, (used, delta, limit) => {
        // exactness
        const s = limitState(used, limit, true);
        if (used >= limit) expect(s).toBe('limit_reached');
        else if (used * 5n >= limit * 4n) expect(s).toBe('near_limit');
        else expect(s).toBe('within_limit');
        // monotonic as used grows
        const s2 = limitState(used + delta, limit, true);
        expect(rank[s2 as keyof typeof rank]).toBeGreaterThanOrEqual(rank[s as keyof typeof rank]);
        // not_supported / not_configured precedence
        expect(limitState(used, limit, false)).toBe('not_supported');
        expect(limitState(used, null, false)).toBe('not_supported');
        expect(limitState(used, null, true)).toBe('not_configured');
      }),
      { numRuns: 200 },
    );
  });

  it('handles exact boundaries', () => {
    expect(limitState(79n, 100n, true)).toBe('within_limit');
    expect(limitState(80n, 100n, true)).toBe('near_limit');
    expect(limitState(99n, 100n, true)).toBe('near_limit');
    expect(limitState(100n, 100n, true)).toBe('limit_reached');
    expect(limitState(0n, 0n, true)).toBe('limit_reached');
  });
});
