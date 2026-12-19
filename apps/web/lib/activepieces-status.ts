/**
 * Reads the workspace's automation capability registry for the dashboard.
 *
 * Server-side only: the caller's own session cookie is forwarded verbatim, no CSRF token is needed
 * because this is a read. Failures are returned as the `unavailable` marker, never thrown, and never
 * turned into an empty or "all disabled" result, so the card can say the status is unknown.
 */
import {
  activepiecesCapabilitiesResponseSchema,
  type ActivepiecesCapabilitiesResponse,
} from '@saas/contracts';
import { requestJson } from './api-client';
import { readWebConfig } from './env';
import { readRequestCookies } from './server-session';

export type CapabilityStatusResult =
  | { readonly kind: 'ready'; readonly data: ActivepiecesCapabilitiesResponse }
  | { readonly kind: 'unavailable' };

export interface CapabilityFetchOptions {
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly cookieSource?: () => string | null;
}

/** Fetches capabilities with explicit transport options (used by tests). */
export async function fetchActivepiecesCapabilities(
  tenantId: string,
  workspaceId: string,
  options: CapabilityFetchOptions,
): Promise<CapabilityStatusResult> {
  const result = await requestJson({
    baseUrl: options.baseUrl,
    path: `/tenants/${encodeURIComponent(tenantId)}/workspaces/${encodeURIComponent(workspaceId)}/activepieces/capabilities`,
    method: 'GET',
    schema: activepiecesCapabilitiesResponseSchema,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.cookieSource === undefined ? {} : { cookieSource: options.cookieSource }),
  });
  return result.ok ? { kind: 'ready', data: result.data } : { kind: 'unavailable' };
}

/** Server-component entry point: binds the request's session cookie and the web config. */
export async function readActivepiecesCapabilities(
  tenantId: string,
  workspaceId: string,
): Promise<CapabilityStatusResult> {
  const config = readWebConfig();
  const cookie = await readRequestCookies();
  return fetchActivepiecesCapabilities(tenantId, workspaceId, {
    baseUrl: config.apiBaseUrl,
    timeoutMs: config.apiTimeoutMs,
    cookieSource: () => cookie,
  });
}
