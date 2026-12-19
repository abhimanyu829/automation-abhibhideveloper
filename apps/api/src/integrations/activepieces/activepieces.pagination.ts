import { ActivepiecesError } from './activepieces.errors';

/**
 * Pagination primitives for the vendor reads that will exist once the platform API is licensed.
 *
 * Built now, with tests, because a pagination helper written alongside its first caller is a
 * pagination helper shaped around that caller. The requirements are independent of any endpoint:
 * a page size the caller cannot inflate, a page count it cannot inflate, and a refusal when the
 * vendor's own paging metadata is self-inconsistent.
 *
 * Nothing here touches the network. The caller supplies a page fetcher; this module bounds it.
 */

export interface PageRequest {
  readonly pageSize: number;
  /** Opaque vendor cursor. Never constructed, never parsed. */
  readonly cursor: string | null;
}

export interface Page<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export interface PaginationLimits {
  readonly pageSize: number;
  readonly maxPages: number;
  readonly maxItems: number;
}

export const DEFAULT_PAGINATION_LIMITS: PaginationLimits = {
  pageSize: 50,
  // Five pages of fifty is 250 items: more than a workspace list needs, few enough that a caller
  // cannot turn one request into hundreds of vendor calls (§P5-132).
  maxPages: 5,
  maxItems: 250,
};

const MAX_PAGE_SIZE = 100;

/**
 * Clamps a caller-supplied page size into the allowed band.
 *
 * A caller asking for `1000` gets 100 and no error: the request is still useful, and failing it
 * would make the client responsible for knowing our limits. A non-integer or non-positive value is
 * refused, because that indicates a bug rather than a preference.
 */
export function clampPageSize(
  requested: number | undefined,
  limits: PaginationLimits = DEFAULT_PAGINATION_LIMITS,
): number {
  if (requested === undefined) return Math.min(limits.pageSize, MAX_PAGE_SIZE);
  if (!Number.isInteger(requested) || requested < 1) {
    throw new ActivepiecesError(
      'ACTIVEPIECES_REQUEST_REJECTED',
      'page size must be a positive integer',
    );
  }
  return Math.min(requested, MAX_PAGE_SIZE);
}

/**
 * Follows a cursor chain under a hard bound.
 *
 * Refuses three ways, all of which are vendor-behaviour bugs that would otherwise become our
 * infinite loop or our memory exhaustion:
 *
 * - more pages than `maxPages`
 * - the same cursor returned twice (a cycle)
 * - more items than `maxItems`
 */
export async function collectPages<T>(
  fetchPage: (request: PageRequest) => Promise<Page<T>>,
  options: { pageSize?: number; limits?: PaginationLimits } = {},
): Promise<readonly T[]> {
  const limits = options.limits ?? DEFAULT_PAGINATION_LIMITS;
  const pageSize = clampPageSize(options.pageSize, limits);
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;

  for (let page = 1; page <= limits.maxPages; page += 1) {
    const result = await fetchPage({ pageSize, cursor });
    items.push(...result.items);
    if (items.length > limits.maxItems) {
      throw new ActivepiecesError(
        'ACTIVEPIECES_REQUEST_REJECTED',
        `Activepieces returned more than ${String(limits.maxItems)} items; the caller must narrow the query.`,
      );
    }
    if (result.nextCursor === null) return items;
    if (seen.has(result.nextCursor)) {
      throw new ActivepiecesError(
        'ACTIVEPIECES_REQUEST_REJECTED',
        'Activepieces returned a repeating page cursor.',
      );
    }
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }

  throw new ActivepiecesError(
    'ACTIVEPIECES_REQUEST_REJECTED',
    `Activepieces returned more than ${String(limits.maxPages)} pages; the caller must narrow the query.`,
  );
}
