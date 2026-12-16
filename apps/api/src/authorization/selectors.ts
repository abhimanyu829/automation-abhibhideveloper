/**
 * Tenant and workspace selectors.
 *
 * A selector is *not* authority. It answers "which of my memberships is this request
 * about?"; `AuthorizationService` then re-reads that membership from the database before
 * anything is decided. Both spellings are supported because the same route is reachable
 * from a browser (header, after the tenant switcher) and from a nested REST path
 * (`/tenants/:tenantId/workspaces/:workspaceId`), and they must resolve identically.
 *
 * Three outcomes matter, and ambiguity is not one that gets resolved by picking a winner:
 * a header and a route parameter that disagree are refused, because guessing which one the
 * client meant is how a request ends up acting in a tenant nobody asked for.
 */

/** Header the browser client names its tenant in. */
export const TENANT_ID_HEADER = 'x-tenant-id';

/** Header the browser client names its workspace in. */
export const WORKSPACE_ID_HEADER = 'x-workspace-id';

/** Route parameter names accepted as selectors. */
export const TENANT_ID_PARAM = 'tenantId';
export const WORKSPACE_ID_PARAM = 'workspaceId';

export type SelectorRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly value: string }
  | { readonly kind: 'conflict' };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** True when a selector is a syntactically valid identifier. Case-insensitive, as UUIDs are. */
export function isSelectorId(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function headerCandidates(request: unknown, name: string): string[] {
  if (typeof request !== 'object' || request === null) {
    return [];
  }
  const headers = (request as { headers?: unknown }).headers;
  if (typeof headers !== 'object' || headers === null) {
    return [];
  }
  const raw = (headers as Record<string, unknown>)[name];
  if (typeof raw === 'string') {
    return [raw];
  }
  // A repeated header arrives as an array; every value is kept so disagreement is visible
  // instead of silently discarded.
  if (Array.isArray(raw)) {
    return raw.filter((entry): entry is string => typeof entry === 'string');
  }
  return [];
}

function paramCandidates(request: unknown, name: string): string[] {
  if (typeof request !== 'object' || request === null) {
    return [];
  }
  const params = (request as { params?: unknown }).params;
  if (typeof params !== 'object' || params === null) {
    return [];
  }
  const raw = (params as Record<string, unknown>)[name];
  return typeof raw === 'string' ? [raw] : [];
}

/**
 * Reads one selector from a request.
 *
 * Values are trimmed and lower-cased: a UUID is case-insensitive, and normalising here keeps
 * the comparison with the database's textual form exact.
 */
export function readSelector(
  request: unknown,
  headerName: string,
  paramName: string,
): SelectorRead {
  const candidates = [
    ...headerCandidates(request, headerName),
    ...paramCandidates(request, paramName),
  ]
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value.length > 0);

  const first = candidates[0];
  if (first === undefined) {
    return { kind: 'absent' };
  }
  if (candidates.some((candidate) => candidate !== first)) {
    return { kind: 'conflict' };
  }
  return { kind: 'present', value: first };
}
