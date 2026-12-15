/** Result of probing a downstream dependency. */
export interface ProbeResult {
  readonly ok: boolean;
  /** Round-trip latency of the probe in milliseconds, when measurable. */
  readonly latencyMs: number | null;
  /** Sanitized reason for failure. Never contains hosts or credentials. */
  readonly message: string | null;
}

/** Default upper bound for a single dependency probe. */
export const DEFAULT_PROBE_TIMEOUT_MS = 2000;

/**
 * Races a promise against a deadline so a hung dependency cannot hold a
 * readiness request open indefinitely.
 *
 * The underlying operation is not cancelled (drivers handle their own socket
 * timeouts); the caller simply stops waiting and reports the probe as failed.
 */
export async function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutMessage = 'operation timed out',
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), Math.max(1, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Measures wall-clock duration of an async operation in milliseconds. */
export async function measure<T>(
  operation: () => Promise<T>,
): Promise<{ value: T; durationMs: number }> {
  const startedAt = process.hrtime.bigint();
  const value = await operation();
  const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
  return { value, durationMs: Math.round(durationMs) };
}
