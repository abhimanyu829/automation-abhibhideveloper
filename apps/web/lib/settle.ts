import type { ApiResult } from './api-client';

/**
 * The outcome of one independent summary read.
 *
 * `hidden`: the API refused the caller (403); the card is omitted.
 * `unavailable`: any other failure; the card says the value is unknown.
 * A failed read never carries a value, so it can never be rendered as zero.
 */
export type Settled<T> =
  | { readonly kind: 'data'; readonly data: T }
  | { readonly kind: 'hidden' }
  | { readonly kind: 'unavailable' };

/** Maps a result to data, hidden (403) or unavailable (anything else). */
export function settle<T>(result: ApiResult<T>): Settled<T> {
  if (result.ok) {
    return { kind: 'data', data: result.data };
  }
  return result.error.status === 403 ? { kind: 'hidden' } : { kind: 'unavailable' };
}
