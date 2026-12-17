import { ActivepiecesError, isRetryable } from './activepieces.errors';

/**
 * Bounded retry for *safe* operations only.
 *
 * The brief is specific about this (§13): retry only safe idempotent reads, respect vendor retry
 * hints, never blindly retry provisioning, flow creation, activation, credential creation or
 * deletes, and use bounded exponential backoff with jitter and a deadline.
 *
 * The policy here is therefore split in two:
 *
 * - Which failures may be retried is decided by {@link isRetryable}, which only ever returns true
 *   for timeout, rate-limit and outage codes. A `402`, `403`, `404` or `409` is never retried,
 *   because retrying it cannot help and can duplicate a side effect.
 * - Which *operations* may be retried at all is a decision at the call site. Every current operation
 *   is a read, so this module offers {@link withReadRetries} only; there is deliberately no
 *   `withRetries` for mutations to be misused.
 */

export interface RetryPolicy {
  /** Total attempts including the first. */
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Wall-clock budget across all attempts, including sleeps. */
  readonly deadlineMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  // Three attempts is enough to ride out a restart or a blip, and short enough that a caller's own
  // timeout is still the dominant bound.
  maxAttempts: 3,
  baseDelayMs: 250,
  maxDelayMs: 2_000,
  deadlineMs: 5_000,
};

export interface RetryDependencies {
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly now?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Full-jitter exponential backoff.
 *
 * Full jitter (a uniform value between zero and the capped backoff) rather than a fixed delay: when
 * several requests fail together — which is what an outage looks like — fixed delays make them
 * return together and hit the recovering vendor as a second, self-inflicted spike.
 */
export function backoffDelayMs(attempt: number, policy: RetryPolicy, random: () => number): number {
  const exponential = policy.baseDelayMs * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(exponential, policy.maxDelayMs);
  return Math.floor(random() * capped);
}

/**
 * Runs a read with bounded retries.
 *
 * Vendor `Retry-After` is honoured when it is *longer* than our backoff, and ignored when it would
 * exceed the deadline: waiting past the budget is not a retry, it is a stall.
 */
export async function withReadRetries<T>(
  operation: () => Promise<T>,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
  dependencies: RetryDependencies = {},
): Promise<T> {
  const sleep = dependencies.sleep ?? defaultSleep;
  const random = dependencies.random ?? Math.random;
  const now = dependencies.now ?? ((): number => Date.now());
  const startedAt = now();

  let lastError: unknown;
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const retryable =
        error instanceof ActivepiecesError && isRetryable(error.code);
      const attemptsLeft = attempt < policy.maxAttempts;
      if (!retryable || !attemptsLeft) throw error;

      const remaining = policy.deadlineMs - (now() - startedAt);
      if (remaining <= 0) throw error;

      const hinted =
        error instanceof ActivepiecesError && error.retryAfterMs !== null ? error.retryAfterMs : 0;
      const backoff = backoffDelayMs(attempt, policy, random);
      const delay = Math.min(Math.max(backoff, hinted), remaining, policy.maxDelayMs);
      await sleep(delay);
    }
  }

  // The loop either returns or throws, so this is unreachable; kept so the function has no
  // implicit `undefined` return path.
  throw lastError;
}
