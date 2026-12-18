import { describe, expect, it } from 'vitest';
import {
  computeCost,
  estimatePromptTokens,
  estimateReservation,
  formatMinor,
  type AiPriceRate,
} from '../../src/ai/ai.cost';

/**
 * P7-COST — the money arithmetic, tested without a database, a network, or a clock.
 *
 * The reason this file exists at all: a cost that is wrong by a rounding rule is a billing dispute, and a
 * cost reported as `0` for an unmeasured request is a silent overcharge. Both are decided by these four
 * pure functions.
 */

const USD_RATE: AiPriceRate = {
  priceId: 'price-1',
  currency: 'USD',
  minorUnitsPerMajor: 100,
  // $0.15 per million input tokens, $0.60 per million output tokens — a realistic cheap model.
  inputPerMillionMinor: 15,
  outputPerMillionMinor: 60,
  source: 'platform_rate',
};

describe('AI cost arithmetic (P7-COST)', () => {
  it('P7-COST-001 charges a whole request in integer minor units', () => {
    // 1000 input tokens at $0.15/M = $0.00015 → rounds to 0 minor units.
    // 2000 output tokens at $0.60/M = $0.0012 → rounds to 0 minor units.
    const tiny = computeCost(USD_RATE, { promptTokens: 1000, completionTokens: 2000 });
    expect(tiny).toMatchObject({ amountMinor: 0, currency: 'USD', minorUnitsPerMajor: 100 });

    // 1M input + 1M output = 15 + 60 = 75 minor units ($0.75). Exact, no float drift.
    const million = computeCost(USD_RATE, { promptTokens: 1_000_000, completionTokens: 1_000_000 });
    expect(million?.amountMinor).toBe(75);

    // A rate whose per-token price is not representable as a fraction of a cent still rounds half-up
    // per side, never per total: 3 tokens at 1/3 of a minor unit per token.
    const odd: AiPriceRate = {
      ...USD_RATE,
      inputPerMillionMinor: 333_334,
      outputPerMillionMinor: 0,
    };
    // 1 token × 333334/1e6 = 0.333334 → 0. 3 tokens → 1.000002 → 1.
    expect(computeCost(odd, { promptTokens: 1, completionTokens: 0 })?.amountMinor).toBe(0);
    expect(computeCost(odd, { promptTokens: 3, completionTokens: 0 })?.amountMinor).toBe(1);
  });

  it('P7-COST-002 reports an unknown cost as null rather than a fabricated zero', () => {
    // No price in force: the ledger records COST_UNKNOWN. This is the property the whole phase turns on.
    expect(computeCost(null, { promptTokens: 100, completionTokens: 100 })).toBeNull();
    // A price exists but the provider omitted usage: a partial charge would be a guess.
    expect(computeCost(USD_RATE, { promptTokens: null, completionTokens: 100 })).toBeNull();
    expect(computeCost(USD_RATE, { promptTokens: 100, completionTokens: null })).toBeNull();
    expect(computeCost(USD_RATE, { promptTokens: null, completionTokens: null })).toBeNull();
  });

  it('P7-COST-003 reserves a conservative ceiling, never a floor', () => {
    const estimate = estimateReservation(USD_RATE, {
      promptTokensEstimate: 4000,
      maxOutputTokens: 1024,
    });
    // 4000 input → 0.06 minor → rounds to 0; 1024 output → 0.0614 → 0. The floor of 1 minor unit applies,
    // so a zero-rate model cannot be used to bypass budget accounting.
    expect(estimate).toMatchObject({ estimatedMinor: 1, currency: 'USD' });

    const big = estimateReservation(USD_RATE, {
      promptTokensEstimate: 1_000_000,
      maxOutputTokens: 1_000_000,
    });
    expect(big?.estimatedMinor).toBe(75);

    // No rate: nothing to reserve, and the request settles as cost-unknown.
    expect(
      estimateReservation(null, { promptTokensEstimate: 100, maxOutputTokens: 10 }),
    ).toBeNull();
  });

  it('P7-COST-004 estimates prompt size monotonically and never at zero', () => {
    const short = estimatePromptTokens([{ content: 'hello' }]);
    const longer = estimatePromptTokens([{ content: 'hello'.repeat(100) }]);
    expect(short).toBeGreaterThan(0);
    expect(longer).toBeGreaterThan(short);
    // An empty message still costs framing tokens in every real tokenizer.
    expect(estimatePromptTokens([{ content: '' }])).toBeGreaterThan(0);
    expect(estimatePromptTokens([])).toBe(0);
  });

  it('P7-COST-005 formats minor units for display without inventing precision', () => {
    expect(formatMinor(1234, 100)).toBe('12.34');
    expect(formatMinor(5, 100)).toBe('0.05');
    expect(formatMinor(1000, 100)).toBe('10.00');
    // A zero-decimal currency (minor unit = major unit) prints no fraction at all.
    expect(formatMinor(1234, 1)).toBe('1234');
    expect(formatMinor(1, 1_000)).toBe('0.001');
  });
});
