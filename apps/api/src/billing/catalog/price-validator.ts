import {
  billingIntervalSchema,
  priceAmountMinorSchema,
  supportedCurrencySchema,
  type BillingInterval,
  type SupportedCurrency,
} from '@saas/contracts';

const AMOUNT_FORMAT = /^[1-9][0-9]{0,11}$/;

export interface PriceInput {
  readonly amountMinor: unknown;
  readonly currency: unknown;
  readonly interval: unknown;
}

export interface ValidPrice {
  readonly amountMinor: string;
  readonly currency: SupportedCurrency;
  readonly interval: BillingInterval;
}

export type PriceValidationResult =
  | { readonly ok: true; readonly value: ValidPrice }
  | { readonly ok: false; readonly errors: readonly string[] };

/**
 * Pure price validation (Requirements 2.1-2.5). The amount must be an integer in minor
 * units, supplied as a decimal string or a bigint; JS numbers (which may be floats) are
 * always rejected. Range is 1..100000000000.
 */
export function validatePrice(input: PriceInput): PriceValidationResult {
  const errors: string[] = [];

  let amountText: unknown = input.amountMinor;
  if (typeof amountText === 'bigint') amountText = amountText.toString();
  // Gate on the format first: the contract schema's range refinement also runs when the
  // regex fails, and BigInt() throws on inputs such as "1.5".
  const amount =
    typeof amountText === 'string' && AMOUNT_FORMAT.test(amountText)
      ? priceAmountMinorSchema.safeParse(amountText)
      : ({ success: false } as const);
  if (!amount.success) errors.push('amountMinor');

  const currency = supportedCurrencySchema.safeParse(input.currency);
  if (!currency.success) errors.push('currency');

  const interval = billingIntervalSchema.safeParse(input.interval);
  if (!interval.success) errors.push('interval');

  if (!amount.success || !currency.success || !interval.success) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    value: { amountMinor: amount.data, currency: currency.data, interval: interval.data },
  };
}
