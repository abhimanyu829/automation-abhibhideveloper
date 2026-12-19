/**
 * The usage client (customer summary and platform-staff read).
 *
 * Both routes return the same `UsageSummary`, parsed with the contracts schema. The customer route
 * selects the tenant with `x-tenant-id` (verified by the API against membership); the staff route takes
 * an explicit tenant id in the query. Quantities stay decimal strings end to end.
 */

import {
  adminUsageQuerySchema,
  usageSummarySchema,
  type AdminUsageQuery,
  type UsageSummary,
} from '@saas/contracts';
import { requestJson, type ApiResult } from './api-client';

export interface UsageClientOptions {
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly cookieSource?: () => string | null;
}

export interface UsageClient {
  getUsageSummary(tenantId: string, workspaceId?: string): Promise<ApiResult<UsageSummary>>;
  getAdminUsage(query: AdminUsageQuery): Promise<ApiResult<UsageSummary>>;
}

export function createUsageClient(options: UsageClientOptions): UsageClient {
  const common = {
    baseUrl: options.baseUrl,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.cookieSource === undefined ? {} : { cookieSource: options.cookieSource }),
  };

  return {
    getUsageSummary: (tenantId, workspaceId) =>
      requestJson({
        ...common,
        method: 'GET',
        path:
          workspaceId === undefined
            ? '/usage/summary'
            : `/usage/summary?workspaceId=${encodeURIComponent(workspaceId)}`,
        schema: usageSummarySchema,
        headers: { 'x-tenant-id': tenantId },
      }),
    getAdminUsage: (query) => {
      const parsed = adminUsageQuerySchema.parse(query);
      const params = new URLSearchParams({ tenantId: parsed.tenantId });
      if (parsed.workspaceId !== undefined) params.set('workspaceId', parsed.workspaceId);
      if (parsed.from !== undefined) params.set('from', parsed.from);
      if (parsed.to !== undefined) params.set('to', parsed.to);
      return requestJson({
        ...common,
        method: 'GET',
        path: `/admin/usage?${params.toString()}`,
        schema: usageSummarySchema,
      });
    },
  };
}
