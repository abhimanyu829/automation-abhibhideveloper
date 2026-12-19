import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { validateEntitlements } from '../../src/billing/catalog/entitlement-validator';
import { validatePrice } from '../../src/billing/catalog/price-validator';

const MAX = 100000000000n;
const runs = { numRuns: 200 };
const validCurrency = fc.constantFrom('INR', 'USD');
const validInterval = fc.constantFrom('monthly', 'annual');

describe('price validator', () => {
  // **Property 3: Price validation**
  // **Validates: Requirements 2.1, 2.2, 2.3, 2.4, 2.5**
  it('Property 3: accepts in-range integer amounts with allowed currency and interval', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 1n, max: MAX }),
        fc.boolean(),
        validCurrency,
        validInterval,
        (amount, asBigint, currency, interval) => {
          const r = validatePrice({
            amountMinor: asBigint ? amount : amount.toString(),
            currency,
            interval,
          });
          expect(r.ok).toBe(true);
          if (r.ok) expect(r.value.amountMinor).toBe(amount.toString());
        },
      ),
      runs,
    );
  });

  it('Property 3: rejects out-of-range, non-integer, number-typed or malformed amounts', () => {
    const bad = fc.oneof(
      fc.bigInt({ min: -(10n ** 15n), max: 0n }).map((b) => b.toString()),
      fc.bigInt({ min: MAX + 1n, max: 10n ** 20n }).map((b) => b.toString()),
      fc.double({ noNaN: true }).map((d) => d as unknown), // JS numbers, never accepted
      fc.integer({ min: 1, max: 1000 }).map((n) => `${n}.5`),
      fc.integer({ min: 1, max: 1000 }).map((n) => `${n}.0`),
      fc.constantFrom('', ' ', 'abc', '1e5', '01', '+5', null, undefined, {}),
    );
    fc.assert(
      fc.property(bad, validCurrency, validInterval, (amountMinor, currency, interval) => {
        expect(validatePrice({ amountMinor, currency, interval }).ok).toBe(false);
      }),
      runs,
    );
  });

  it('Property 3: rejects currencies outside the allow-list and unknown intervals', () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => s !== 'INR' && s !== 'USD'),
        fc.string().filter((s) => s !== 'monthly' && s !== 'annual'),
        (currency, interval) => {
          expect(validatePrice({ amountMinor: '100', currency, interval: 'monthly' }).ok).toBe(
            false,
          );
          expect(validatePrice({ amountMinor: '100', currency: 'INR', interval }).ok).toBe(false);
        },
      ),
      runs,
    );
  });

  it('accepts boundary amounts 1 and 100000000000 and rejects 0 and 100000000001', () => {
    const base = { currency: 'INR', interval: 'annual' };
    expect(validatePrice({ ...base, amountMinor: '1' }).ok).toBe(true);
    expect(validatePrice({ ...base, amountMinor: MAX }).ok).toBe(true);
    expect(validatePrice({ ...base, amountMinor: '0' }).ok).toBe(false);
    expect(validatePrice({ ...base, amountMinor: '100000000001' }).ok).toBe(false);
  });
});

describe('entitlement validator', () => {
  const validMap = fc.record(
    {
      'workspace.max_count': fc.integer({ min: 0, max: 1_000_000 }),
      'ai.enabled': fc.boolean(),
      'ai.allowed_models': fc.array(fc.stringMatching(/^[a-z][a-z0-9-]{1,63}$/), { maxLength: 20 }),
      'ai.rpm_limit': fc.integer({ min: 1, max: 10000 }),
      'ai.period_tokens': fc.integer({ min: 1, max: 1_000_000_000_000 }),
    },
    { requiredKeys: [] },
  );

  // **Property 4: Entitlement definition validation**
  // **Validates: Requirements 3.1, 3.2, 3.3**
  it('Property 4: accepts any map of known capabilities with in-range typed values', () => {
    fc.assert(
      fc.property(validMap, (map) => {
        expect(validateEntitlements(map).ok).toBe(true);
      }),
      runs,
    );
  });

  it('Property 4: rejects maps containing an unknown capability', () => {
    const known = [
      'workspace.max_count',
      'ai.enabled',
      'ai.allowed_models',
      'ai.rpm_limit',
      'ai.period_tokens',
    ];
    fc.assert(
      fc.property(
        validMap,
        fc.string({ minLength: 1 }).filter((k) => !known.includes(k) && k !== '__proto__'),
        (map, key) => {
          expect(validateEntitlements({ ...map, [key]: 1 }).ok).toBe(false);
        },
      ),
      runs,
    );
  });

  it('Property 4: rejects wrong-typed or out-of-range values', () => {
    const bad = fc.oneof(
      fc.record({
        'workspace.max_count': fc.oneof(
          fc.integer({ max: -1 }),
          fc.integer({ min: 1_000_001 }),
          fc.double({ min: 0.01, max: 100, noInteger: true }),
          fc.string(),
        ),
      }),
      fc.record({ 'ai.enabled': fc.oneof(fc.string(), fc.integer(), fc.constant(null)) }),
      fc.record({
        'ai.rpm_limit': fc.oneof(
          fc.integer({ max: 0 }),
          fc.integer({ min: 10001 }),
          fc.boolean(),
          fc.string(),
        ),
      }),
      fc.record({
        'ai.period_tokens': fc.oneof(
          fc.integer({ max: 0 }),
          fc.integer({ min: 1_000_000_000_001, max: Number.MAX_SAFE_INTEGER }),
          fc.double({ min: 0.01, max: 100, noInteger: true }),
          fc.boolean(),
          fc.string(),
        ),
      }),
      fc.record({
        'ai.allowed_models': fc.oneof(
          fc.string(),
          fc.array(fc.integer(), { minLength: 1 }),
          fc.constant(['Bad Alias']),
        ),
      }),
    );
    fc.assert(
      fc.property(bad, (map) => {
        expect(validateEntitlements(map).ok).toBe(false);
      }),
      runs,
    );
  });
});
