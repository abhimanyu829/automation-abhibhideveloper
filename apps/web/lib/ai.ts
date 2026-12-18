/**
 * The AI control-plane client.
 *
 * One file for both audiences, the same way the template client is one file: the transport, the CSRF
 * strategy and the error envelope must not drift between the administrator screens and the workspace
 * status view. What separates them is authority, and that is enforced by the API — `/admin/ai/*` answers
 * 403 to anyone without platform staff authority and a stepped-up session, so a function here cannot
 * widen access. The request path (`/ai/*`) is authenticated by the caller's own session, and the API
 * derives the tenant from the verified membership behind the `x-tenant-id` selector.
 *
 * Two things are deliberately absent. There is no function that returns a provider's API key, because the
 * platform never holds one: a provider row carries a credential *reference* resolved by the gateway
 * process. And there is no function that returns an issued workspace secret a second time — the API shows
 * it once, at issue, and stores only its SHA-256.
 */

import {
  aiAccessKeyListResponseSchema,
  aiModelListResponseSchema,
  aiModelSummarySchema,
  aiProviderConnectionTestResponseSchema,
  aiProviderListResponseSchema,
  aiProviderSummarySchema,
  aiUsageListResponseSchema,
  aiWorkspaceAccessResponseSchema,
  issuedAiAccessKeyResponseSchema,
  type AiAccessKeyListResponse,
  type AiModelListResponse,
  type AiModelSummary,
  type AiProviderConnectionTestResponse,
  type AiProviderListResponse,
  type AiProviderSummary,
  type AiUsageListResponse,
  type AiWorkspaceAccessResponse,
  type CreateAiModelPriceRequest,
  type CreateAiModelRequest,
  type CreateAiProviderRequest,
  type IssueAiAccessKeyRequest,
  type IssuedAiAccessKeyResponse,
  type UpdateAiModelRequest,
  type UpdateAiProviderRequest,
  type UpsertAiWorkspacePolicyRequest,
} from '@saas/contracts';
import { requestJson, type ApiResult, type HttpMethod } from './api-client';
import type { CsrfToken } from './csrf';

/** Supplies the CSRF header value for a state-changing request. */
export type CsrfProvider = () => CsrfToken | null;

export interface AiClientOptions {
  readonly baseUrl: string;
  readonly csrf?: CsrfProvider;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly cookieSource?: () => string | null;
}

export interface AiClient {
  // ── Provider and model catalogue (platform staff) ──────────────────────────────
  listProviders(): Promise<ApiResult<AiProviderListResponse>>;
  createProvider(input: CreateAiProviderRequest): Promise<ApiResult<AiProviderSummary>>;
  updateProvider(
    providerId: string,
    input: UpdateAiProviderRequest,
  ): Promise<ApiResult<AiProviderSummary>>;
  testProvider(providerId: string): Promise<ApiResult<AiProviderConnectionTestResponse>>;

  listModels(): Promise<ApiResult<AiModelListResponse>>;
  createModel(input: CreateAiModelRequest): Promise<ApiResult<AiModelSummary>>;
  updateModel(modelId: string, input: UpdateAiModelRequest): Promise<ApiResult<AiModelSummary>>;
  setPrice(modelId: string, input: CreateAiModelPriceRequest): Promise<ApiResult<AiModelSummary>>;

  // ── Workspace governance (platform staff) ─────────────────────────────────────
  setPolicy(
    input: UpsertAiWorkspacePolicyRequest,
  ): Promise<ApiResult<{ readonly updated: boolean }>>;
  listKeys(): Promise<ApiResult<AiAccessKeyListResponse>>;
  issueKey(input: IssueAiAccessKeyRequest): Promise<ApiResult<IssuedAiAccessKeyResponse>>;
  revokeKey(keyId: string): Promise<ApiResult<{ readonly revoked: boolean }>>;
  staffUsage(): Promise<ApiResult<AiUsageListResponse>>;

  // ── The request surface (any authenticated tenant member) ──────────────────────
  workspaceAccess(
    tenantId: string,
    workspaceId: string,
  ): Promise<ApiResult<AiWorkspaceAccessResponse>>;
  workspaceUsage(tenantId: string, workspaceId: string): Promise<ApiResult<AiUsageListResponse>>;
}

/** Encodes a segment so an id can never forge a path. */
function segment(value: string): string {
  return encodeURIComponent(value);
}

export function createAiClient(options: AiClientOptions): AiClient {
  const common = {
    baseUrl: options.baseUrl,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.cookieSource === undefined ? {} : { cookieSource: options.cookieSource }),
  };

  /**
   * The CSRF double-submit token, or `undefined`.
   *
   * A missing token is never replaced with a guess: the request goes out unchanged and the API's
   * refusal is rendered as a security-check failure, which is what actually happened.
   */
  function headersFor(
    method: HttpMethod,
    extra?: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> | undefined {
    const headers: Record<string, string> = { ...extra };
    if (method !== 'GET' && options.csrf !== undefined) {
      const token = options.csrf();
      if (token !== null) {
        headers['x-csrf-token'] = String(token);
      }
    }
    return Object.keys(headers).length === 0 ? undefined : headers;
  }

  function send<T>(
    method: HttpMethod,
    path: string,
    schema: { parse(input: unknown): T },
    body?: unknown,
    extra?: Readonly<Record<string, string>>,
  ): Promise<ApiResult<T>> {
    const headers = headersFor(method, extra);
    return requestJson({
      ...common,
      method,
      path,
      schema,
      ...(body === undefined ? {} : { body }),
      ...(headers === undefined ? {} : { headers }),
    });
  }

  return {
    listProviders: () => send('GET', '/admin/ai/providers', aiProviderListResponseSchema),
    createProvider: (input) => send('POST', '/admin/ai/providers', aiProviderSummarySchema, input),
    updateProvider: (providerId, input) =>
      send('PUT', `/admin/ai/providers/${segment(providerId)}`, aiProviderSummarySchema, input),
    testProvider: (providerId) =>
      send(
        'POST',
        `/admin/ai/providers/${segment(providerId)}/test`,
        aiProviderConnectionTestResponseSchema,
      ),

    listModels: () => send('GET', '/admin/ai/models', aiModelListResponseSchema),
    createModel: (input) => send('POST', '/admin/ai/models', aiModelSummarySchema, input),
    updateModel: (modelId, input) =>
      send('PUT', `/admin/ai/models/${segment(modelId)}`, aiModelSummarySchema, input),
    setPrice: (modelId, input) =>
      send('POST', `/admin/ai/models/${segment(modelId)}/prices`, aiModelSummarySchema, input),

    setPolicy: (input) =>
      send(
        'PUT',
        '/admin/ai/policies',
        { parse: (value: unknown): { updated: boolean } => value as { updated: boolean } },
        input,
      ),
    listKeys: () => send('GET', '/admin/ai/keys', aiAccessKeyListResponseSchema),
    issueKey: (input) => send('POST', '/admin/ai/keys', issuedAiAccessKeyResponseSchema, input),
    revokeKey: (keyId) =>
      send('POST', `/admin/ai/keys/${segment(keyId)}/revoke`, {
        parse: (value: unknown): { revoked: boolean } => value as { revoked: boolean },
      }),
    staffUsage: () => send('GET', '/admin/ai/usage', aiUsageListResponseSchema),

    workspaceAccess: (tenantId, workspaceId) =>
      send(
        'GET',
        `/ai/access?workspaceId=${segment(workspaceId)}`,
        aiWorkspaceAccessResponseSchema,
        undefined,
        { 'x-tenant-id': tenantId },
      ),
    workspaceUsage: (tenantId, workspaceId) =>
      send(
        'GET',
        `/ai/usage?workspaceId=${segment(workspaceId)}`,
        aiUsageListResponseSchema,
        undefined,
        { 'x-tenant-id': tenantId },
      ),
  };
}
