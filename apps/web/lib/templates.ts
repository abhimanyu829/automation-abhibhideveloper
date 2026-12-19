/**
 * The template marketplace client.
 *
 * Two audiences, one file, on purpose: the admin and customer routes share a transport, a CSRF
 * strategy and an error envelope, and splitting them would let one drift. The separation that matters
 * is which *paths* are reachable, and that is enforced by the API — `/admin/templates/*` answers 403 to
 * anyone without platform staff authority, so a client function here cannot widen access.
 *
 * Note what is missing: no customer download function. The API offers no package download route, and
 * inventing one here would only produce a 404 with extra steps.
 */

import {
  adminTemplateDetailSchema,
  adminTemplateListResponseSchema,
  adminTemplateVersionListResponseSchema,
  marketplaceTemplateDetailSchema,
  marketplaceTemplateListResponseSchema,
  templateDeploymentPreflightResponseSchema,
  templatePackageUploadResponseSchema,
  type AdminTemplateDetail,
  type AdminTemplateListQuery,
  type AdminTemplateListResponse,
  type AdminTemplateVersionListResponse,
  type CreateTemplateRequest,
  type MarketplaceTemplateListQuery,
  type MarketplaceTemplateListResponse,
  type MarketplaceTemplateDetail,
  type TemplateDeploymentPreflightResponse,
  type TemplatePackageUploadResponse,
  type UpdateTemplateRequest,
} from '@saas/contracts';
import { requestJson, type ApiResult, type HttpMethod } from './api-client';
import type { CsrfToken } from './csrf';

/** Supplies the CSRF header value for a state-changing request. */
export type CsrfProvider = () => CsrfToken | null;

export interface TemplateClientOptions {
  readonly baseUrl: string;
  readonly csrf?: CsrfProvider;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly cookieSource?: () => string | null;
}

export interface UploadContext {
  /** The package bytes, read from the file input. */
  readonly bytes: Uint8Array;
  readonly fileName: string;
}

export interface TemplateClient {
  listMarketplace(
    query?: MarketplaceTemplateListQuery,
  ): Promise<ApiResult<MarketplaceTemplateListResponse>>;
  getMarketplaceTemplate(slug: string): Promise<ApiResult<MarketplaceTemplateDetail>>;
  deploymentPreflight(slug: string): Promise<ApiResult<TemplateDeploymentPreflightResponse>>;
  globalDeploymentPreflight(): Promise<ApiResult<TemplateDeploymentPreflightResponse>>;

  listAdminTemplates(query?: AdminTemplateListQuery): Promise<ApiResult<AdminTemplateListResponse>>;
  getAdminTemplate(templateId: string): Promise<ApiResult<AdminTemplateDetail>>;
  listVersions(templateId: string): Promise<ApiResult<AdminTemplateVersionListResponse>>;
  createTemplate(input: CreateTemplateRequest): Promise<ApiResult<AdminTemplateDetail>>;
  updateTemplate(
    templateId: string,
    input: UpdateTemplateRequest,
  ): Promise<ApiResult<AdminTemplateDetail>>;
  uploadVersion(
    templateId: string,
    upload: UploadContext,
  ): Promise<ApiResult<TemplatePackageUploadResponse>>;
  submitForReview(templateId: string): Promise<ApiResult<AdminTemplateDetail>>;
  publish(templateId: string, versionId: string): Promise<ApiResult<AdminTemplateDetail>>;
  unpublish(templateId: string): Promise<ApiResult<AdminTemplateDetail>>;
  archive(templateId: string): Promise<ApiResult<AdminTemplateDetail>>;
}

/** Encodes a segment so a slug or id can never forge a path. */
function segment(value: string): string {
  return encodeURIComponent(value);
}

/** Builds a query string from the parts that were actually supplied. */
function queryString(query: Record<string, string | number | undefined> | undefined): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === '') continue;
    params.set(key, String(value));
  }
  const encoded = params.toString();
  return encoded === '' ? '' : `?${encoded}`;
}

export function createTemplateClient(options: TemplateClientOptions): TemplateClient {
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
  function headersFor(method: HttpMethod): Readonly<Record<string, string>> | undefined {
    if (method === 'GET' || options.csrf === undefined) {
      return undefined;
    }
    const token = options.csrf();
    return token === null ? undefined : { 'x-csrf-token': String(token) };
  }

  function send<T>(
    method: HttpMethod,
    path: string,
    schema: { parse(input: unknown): T },
    body?: unknown,
  ): Promise<ApiResult<T>> {
    const headers = headersFor(method);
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
    listMarketplace: (query) =>
      send(
        'GET',
        `/templates${queryString({
          query: query?.query,
          category: query?.category,
          tag: query?.tag,
          sort: query?.sort,
          page: query?.page,
          pageSize: query?.pageSize,
        })}`,
        marketplaceTemplateListResponseSchema,
      ),
    getMarketplaceTemplate: (slug) =>
      send('GET', `/templates/${segment(slug)}`, marketplaceTemplateDetailSchema),
    deploymentPreflight: (slug) =>
      send(
        'POST',
        `/templates/${segment(slug)}/deployment-preflight`,
        templateDeploymentPreflightResponseSchema,
      ),
    globalDeploymentPreflight: () =>
      send('GET', '/templates/deployment-preflight', templateDeploymentPreflightResponseSchema),

    listAdminTemplates: (query) =>
      send(
        'GET',
        `/admin/templates${queryString({
          status: query?.status,
          query: query?.query,
          page: query?.page,
          pageSize: query?.pageSize,
        })}`,
        adminTemplateListResponseSchema,
      ),
    getAdminTemplate: (templateId) =>
      send('GET', `/admin/templates/${segment(templateId)}`, adminTemplateDetailSchema),
    listVersions: (templateId) =>
      send(
        'GET',
        `/admin/templates/${segment(templateId)}/versions`,
        adminTemplateVersionListResponseSchema,
      ),
    createTemplate: (input) => send('POST', '/admin/templates', adminTemplateDetailSchema, input),
    updateTemplate: (templateId, input) =>
      send('PATCH', `/admin/templates/${segment(templateId)}`, adminTemplateDetailSchema, input),
    uploadVersion: (templateId, upload) => {
      const headers = headersFor('POST');
      return requestJson({
        ...common,
        method: 'POST',
        path: `/admin/templates/${segment(templateId)}/versions`,
        schema: templatePackageUploadResponseSchema,
        bodyBytes: { bytes: upload.bytes, contentType: 'application/zip' },
        ...(headers === undefined ? {} : { headers }),
      });
    },
    submitForReview: (templateId) =>
      send('POST', `/admin/templates/${segment(templateId)}/submit`, adminTemplateDetailSchema),
    publish: (templateId, versionId) =>
      send('POST', `/admin/templates/${segment(templateId)}/publish`, adminTemplateDetailSchema, {
        versionId,
      }),
    unpublish: (templateId) =>
      send('POST', `/admin/templates/${segment(templateId)}/unpublish`, adminTemplateDetailSchema),
    archive: (templateId) =>
      send('POST', `/admin/templates/${segment(templateId)}/archive`, adminTemplateDetailSchema),
  };
}
