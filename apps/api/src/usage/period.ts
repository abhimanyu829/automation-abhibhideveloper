export interface UsagePeriod {
  readonly start: Date;
  readonly end: Date;
  readonly source: 'subscription' | 'calendar_month';
}

/**
 * Resolves the metering period for `now`. Uses the subscription period when
 * present, otherwise the UTC calendar month. Periods are half-open [start, end).
 */
export function resolvePeriod(
  subscriptionPeriod: { start: Date; end: Date } | null,
  now: Date,
): UsagePeriod {
  if (subscriptionPeriod !== null) {
    return {
      start: new Date(subscriptionPeriod.start.getTime()),
      end: new Date(subscriptionPeriod.end.getTime()),
      source: 'subscription',
    };
  }
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
    source: 'calendar_month',
  };
}

/** True when start <= instant < end. */
export function isInPeriod(instant: Date, period: { start: Date; end: Date }): boolean {
  const t = instant.getTime();
  return t >= period.start.getTime() && t < period.end.getTime();
}
