/**
 * Cost arithmetic for AI usage.
 *
 * Two rules, both non-negotiable, and both the reason this is a separate pure module:
 *
 *  1. **No floating-point currency.** A price is stored as an integer number of *minor* units per
 *     million tokens, so a charge is `round(tokens × rate / 1e6)` in integers. `0.1 + 0.2` never
 *     enters an invoice.
 *  2. **Unknown is not zero.** When no rate is in force for a model, the cost is `null` — the ledger
 *     records `COST_UNKNOWN`, not a free request. A dashboard that shows `$0.00` for an unmeasured
 *     request is lying, and this phase exists to avoid exactly that.
 *
 * The intermediate product is bounded: a request is capped at 200k tokens per side and a rate at
 * 10^10 minor units per million, so the largest product is 2×10^15 — inside the exact-integer range
 * of a double (`2^53`), which makes the single division safe.
 */

/** A price in force for a model, in integer minor units per million tokens. */
export interface AiPriceRate {
  readonly priceId: string;
  readonly currency: string;
  readonly minorUnitsPerMajor: number;
  readonly inputPerMillionMinor: number;
  readonly outputPerMillionMinor: number;
  readonly source: 'platform_rate' | 'provider_reported';
}

/** Token counts as a provider reports them. Any side may be unknown. */
export interface AiTokenUsage {
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
}

/** A computed charge, or `null` when either the rate or the usage is unknown. */
export interface AiComputedCost {
  readonly amountMinor: number;
  readonly currency: string;
  readonly minorUnitsPerMajor: number;
  readonly source: 'platform_rate' | 'provider_reported';
}

const TOKENS_PER_MILLION = 1_000_000;

/** Rounds one side's charge half-up. Integer in, integer out. */
function sideMinor(tokens: number, ratePerMillion: number): number {
  if (tokens <= 0 || ratePerMillion <= 0) {
    return 0;
  }
  return Math.round((tokens * ratePerMillion) / TOKENS_PER_MILLION);
}

/**
 * Charges a completed request.
 *
 * Returns `null` unless BOTH the prompt and completion counts are known and a rate is in force: a
 * partial cost would be a guess dressed as a measurement.
 */
export function computeCost(rate: AiPriceRate | null, usage: AiTokenUsage): AiComputedCost | null {
  if (rate === null) {
    return null;
  }
  if (usage.promptTokens === null || usage.completionTokens === null) {
    return null;
  }
  const amountMinor =
    sideMinor(usage.promptTokens, rate.inputPerMillionMinor) +
    sideMinor(usage.completionTokens, rate.outputPerMillionMinor);
  return {
    amountMinor,
    currency: rate.currency,
    minorUnitsPerMajor: rate.minorUnitsPerMajor,
    source: rate.source,
  };
}

/**
 * The most a request could cost, used to reserve budget *before* the upstream call.
 *
 * Deliberately conservative in the direction that protects the budget: it assumes the prompt will be
 * as large as the request could be and the completion will hit the cap. An estimate that is too high
 * pauses a request at the ceiling; one that is too low overspends a hard budget, which is the only
 * outcome this function exists to prevent.
 */
export interface AiReservationEstimate {
  readonly estimatedMinor: number;
  readonly currency: string;
  readonly minorUnitsPerMajor: number;
}

export function estimateReservation(
  rate: AiPriceRate | null,
  params: { readonly promptTokensEstimate: number; readonly maxOutputTokens: number },
): AiReservationEstimate | null {
  if (rate === null) {
    // No rate ⇒ nothing to charge ⇒ no reservation. The request still settles as COST_UNKNOWN.
    return null;
  }
  const prompt = sideMinor(params.promptTokensEstimate, rate.inputPerMillionMinor);
  const completion = sideMinor(params.maxOutputTokens, rate.outputPerMillionMinor);
  return {
    // At least one minor unit, so a request that costs "almost nothing" still consumes a slot and a
    // zero-rate model cannot be used to bypass budget accounting entirely.
    estimatedMinor: Math.max(1, prompt + completion),
    currency: rate.currency,
    minorUnitsPerMajor: rate.minorUnitsPerMajor,
  };
}

/**
 * A crude prompt-size estimate in tokens.
 *
 * Four characters per token is the usual rule of thumb for English text across providers. It is used
 * only for a *reservation*; the settled amount always uses the provider's real counts. Being roughly
 * right here costs nothing; being confidently wrong about a hard budget would.
 */
export function estimatePromptTokens(messages: readonly { readonly content: string }[]): number {
  let characters = 0;
  for (const message of messages) {
    characters += message.content.length;
  }
  // Per-message framing overhead is real in every provider's tokenizer.
  return Math.ceil(characters / 4) + messages.length * 4;
}

/** Formats a minor-unit amount for display. Kept here so no screen invents its own rule. */
export function formatMinor(amountMinor: number, minorUnitsPerMajor: number): string {
  const units = Math.max(1, Math.trunc(minorUnitsPerMajor));
  const whole = Math.trunc(amountMinor / units);
  const remainder = Math.abs(amountMinor % units);
  if (units === 1) {
    return String(whole);
  }
  return `${String(whole)}.${String(remainder).padStart(String(units).length - 1, '0')}`;
}
