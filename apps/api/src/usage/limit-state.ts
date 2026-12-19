import type { LimitState } from '@saas/contracts';

/**
 * Derives the limit state using exact integer math.
 * near_limit: used >= 80% of limit and used < limit. limit_reached: used >= limit.
 */
export function limitState(used: bigint, limit: bigint | null, supported: boolean): LimitState {
  if (!supported) return 'not_supported';
  if (limit === null) return 'not_configured';
  if (used >= limit) return 'limit_reached';
  if (used * 5n >= limit * 4n) return 'near_limit';
  return 'within_limit';
}
