/**
 * The identity and tenancy client.
 *
 * It is the only place that knows the `/api/v1/auth/*` and `/api/v1/tenants/*` routes, so a
 * page or form cannot invent a path or forget the CSRF header. Everything else (timeouts,
 * the error envelope, `INVALID_RESPONSE`, cookie forwarding) is the shared transport in
 * `api-client.ts`, and every response is validated against the schema `@saas/contracts`
 * exports for it.
 *
 * Session handling, stated once:
 *  - the session secret lives in an `HttpOnly` cookie this code never reads;
 *  - nothing is written to `localStorage` or `sessionStorage`;
 *  - the browser reaches the API through the same-origin Next rewrite, so the cookies are
 *    first-party and `credentials: 'include'` is belt-and-braces;
 *  - a server component forwards the incoming `Cookie` header instead of minting one.
 */

import {
  acceptedResponseSchema,
  currentUserResponseSchema,
  emailVerifiedResponseSchema,
  loginResponseSchema,
  mfaEnrollmentResponseSchema,
  mfaRecoveryCodesResponseSchema,
  registrationAcceptedResponseSchema,
  sessionListResponseSchema,
  tenantListResponseSchema,
  tenantMemberSchema,
  tenantMembersResponseSchema,
  tenantSummarySchema,
  workspaceDetailResponseSchema,
  workspaceListResponseSchema,
  workspaceMembersResponseSchema,
  type AcceptedResponse,
  type CreateTenantRequest,
  type CurrentUserResponse,
  type EmailVerifiedResponse,
  type LoginRequest,
  type LoginResponse,
  type MfaEnrollmentResponse,
  type RegisterRequest,
  type RegistrationAcceptedResponse,
  type SessionListResponse,
  type TenantListResponse,
  type TenantMember,
  type TenantMembersResponse,
  type TenantSummary,
  type UpdateTenantMemberRequest,
  type UpdateTenantRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceDetailResponse,
  type WorkspaceMember,
  type WorkspaceSummary,
} from '@saas/contracts';
import { requestEmpty, requestJson, type ApiResult, type HttpMethod } from './api-client';
import type { CsrfToken } from './csrf';

/** Supplies the CSRF header value for a state-changing request. */
export type CsrfProvider = () => CsrfToken | null;

export interface SessionClientOptions {
  /**
   * Base URL without a trailing slash. The browser passes `''` so requests stay on this
   * origin and are proxied by the Next rewrite; a server component passes the configured
   * absolute API URL.
   */
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
  /** Server-side only: forwards the inbound `Cookie` header. */
  readonly cookieSource?: () => string | null;
  /** Browser only: reads the CSRF cookie. Omitted on the server, which sends no mutations. */
  readonly csrf?: CsrfProvider;
}

/** MFA step-up proof: the current password, a current code, or both. */
export interface MfaProof {
  readonly password?: string;
  readonly code?: string;
}

/**
 * Recovery codes as returned when they are minted.
 *
 * `@saas/contracts` exports the schema for this payload but not its inferred type, and that
 * package is out of scope for this change, so the shape is declared here and kept in step by
 * the response schema the transport validates against.
 */
export interface RecoveryCodes {
  readonly recoveryCodes: readonly string[];
}

/** Offset pagination for the member listing (`memberPageQuerySchema`). */
export interface MemberPageQuery {
  /** Page size. Bounded server-side to 1..100; the default is 20. */
  readonly limit?: number;
  /** Rows to skip. The response echoes the effective `page` back. */
  readonly offset?: number;
}

export interface SessionClient {
  // ── Identity ────────────────────────────────────────────────────────────────
  register(input: RegisterRequest): Promise<ApiResult<RegistrationAcceptedResponse>>;
  login(input: LoginRequest): Promise<ApiResult<LoginResponse>>;
  logout(): Promise<ApiResult<null>>;
  logoutAll(): Promise<ApiResult<null>>;
  me(): Promise<ApiResult<CurrentUserResponse>>;
  listSessions(): Promise<ApiResult<SessionListResponse>>;
  revokeSession(sessionId: string): Promise<ApiResult<null>>;
  requestEmailVerification(email: string): Promise<ApiResult<AcceptedResponse>>;
  confirmEmailVerification(token: string): Promise<ApiResult<EmailVerifiedResponse>>;
  forgotPassword(email: string): Promise<ApiResult<AcceptedResponse>>;
  resetPassword(token: string, password: string): Promise<ApiResult<null>>;
  changePassword(currentPassword: string, newPassword: string): Promise<ApiResult<null>>;
  beginMfaEnrollment(): Promise<ApiResult<MfaEnrollmentResponse>>;
  confirmMfaEnrollment(code: string): Promise<ApiResult<RecoveryCodes>>;
  verifyMfa(code: string): Promise<ApiResult<LoginResponse>>;
  disableMfa(proof: MfaProof): Promise<ApiResult<null>>;
  regenerateRecoveryCodes(proof: MfaProof): Promise<ApiResult<RecoveryCodes>>;

  // ── Tenancy ─────────────────────────────────────────────────────────────────
  /** `GET /tenants` — the caller's own memberships, which is what the switcher needs. */
  listTenants(): Promise<ApiResult<TenantListResponse['tenants']>>;
  /** `POST /tenants` — the slug is derived server-side, so only a name is sent. */
  createTenant(input: CreateTenantRequest): Promise<ApiResult<TenantSummary>>;
  getTenant(tenantId: string): Promise<ApiResult<TenantSummary>>;
  updateTenant(tenantId: string, input: UpdateTenantRequest): Promise<ApiResult<TenantSummary>>;
  suspendTenant(tenantId: string): Promise<ApiResult<TenantSummary>>;
  reactivateTenant(tenantId: string): Promise<ApiResult<TenantSummary>>;
  listTenantMembers(
    tenantId: string,
    query?: MemberPageQuery,
  ): Promise<ApiResult<TenantMembersResponse>>;
  updateTenantMemberRole(
    tenantId: string,
    userId: string,
    role: UpdateTenantMemberRequest['role'],
  ): Promise<ApiResult<TenantMember>>;
  removeTenantMember(tenantId: string, userId: string): Promise<ApiResult<null>>;

  // ── Workspaces ──────────────────────────────────────────────────────────────
  listWorkspaces(tenantId: string): Promise<ApiResult<readonly WorkspaceSummary[]>>;
  createWorkspace(
    tenantId: string,
    input: { readonly name: string },
  ): Promise<ApiResult<WorkspaceDetailResponse>>;
  getWorkspace(tenantId: string, workspaceId: string): Promise<ApiResult<WorkspaceDetailResponse>>;
  updateWorkspace(
    tenantId: string,
    workspaceId: string,
    input: UpdateWorkspaceRequest,
  ): Promise<ApiResult<WorkspaceDetailResponse>>;
  archiveWorkspace(
    tenantId: string,
    workspaceId: string,
  ): Promise<ApiResult<WorkspaceDetailResponse>>;
  restoreWorkspace(
    tenantId: string,
    workspaceId: string,
  ): Promise<ApiResult<WorkspaceDetailResponse>>;
  listWorkspaceMembers(
    tenantId: string,
    workspaceId: string,
  ): Promise<ApiResult<readonly WorkspaceMember[]>>;
}

/** Adapts a schema into the narrower shape a screen wants, keeping its validation. */
function pluck<TInput, TOutput>(
  schema: { parse(input: unknown): TInput },
  select: (parsed: TInput) => TOutput,
): { parse(input: unknown): TOutput } {
  return {
    parse(input: unknown): TOutput {
      return select(schema.parse(input));
    },
  };
}

/** Encodes a segment so an id can never forge a path. */
function segment(value: string): string {
  return encodeURIComponent(value);
}

/** Builds `?limit=&offset=` from the parts that were actually supplied. */
function memberQueryString(query: MemberPageQuery | undefined): string {
  if (query === undefined) {
    return '';
  }
  const params = new URLSearchParams();
  if (query.limit !== undefined) {
    params.set('limit', String(query.limit));
  }
  if (query.offset !== undefined) {
    params.set('offset', String(query.offset));
  }
  const encoded = params.toString();
  return encoded === '' ? '' : `?${encoded}`;
}

export function createSessionClient(options: SessionClientOptions): SessionClient {
  const common = {
    baseUrl: options.baseUrl,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.cookieSource === undefined ? {} : { cookieSource: options.cookieSource }),
  };

  /**
   * The one place the CSRF header is produced. A missing token is not replaced with a guess:
   * the request goes out unchanged and the API's `403`/`csrf` detail is rendered as
   * `security_check_failed`, which is honest about what happened.
   */
  function headersFor(method: HttpMethod): Readonly<Record<string, string>> | undefined {
    if (method === 'GET' || options.csrf === undefined) {
      return undefined;
    }
    const token = options.csrf();
    if (token === null) {
      return undefined;
    }
    return { [token.headerName]: token.token };
  }

  function get<T>(path: string, schema: { parse(input: unknown): T }): Promise<ApiResult<T>> {
    return requestJson({ ...common, method: 'GET', path, schema });
  }

  function send<T>(
    method: HttpMethod,
    path: string,
    body: unknown,
    schema: { parse(input: unknown): T },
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

  function sendEmpty(method: HttpMethod, path: string, body?: unknown): Promise<ApiResult<null>> {
    const headers = headersFor(method);
    return requestEmpty({
      ...common,
      method,
      path,
      ...(body === undefined ? {} : { body }),
      ...(headers === undefined ? {} : { headers }),
    });
  }

  const tenants = '/tenants';
  const tenantPath = (tenantId: string): string => `${tenants}/${segment(tenantId)}`;
  const workspacePath = (tenantId: string, workspaceId: string): string =>
    `${tenantPath(tenantId)}/workspaces/${segment(workspaceId)}`;

  return {
    register: (input) => send('POST', '/auth/register', input, registrationAcceptedResponseSchema),
    login: (input) => send('POST', '/auth/login', input, loginResponseSchema),
    logout: () => sendEmpty('POST', '/auth/logout'),
    logoutAll: () => sendEmpty('POST', '/auth/logout-all'),
    me: () => get('/auth/me', currentUserResponseSchema),
    listSessions: () => get('/auth/sessions', sessionListResponseSchema),
    revokeSession: (sessionId) => sendEmpty('DELETE', `/auth/sessions/${segment(sessionId)}`),
    requestEmailVerification: (email) =>
      send('POST', '/auth/email/verification/request', { email }, acceptedResponseSchema),
    confirmEmailVerification: (token) =>
      send('POST', '/auth/email/verification/confirm', { token }, emailVerifiedResponseSchema),
    forgotPassword: (email) =>
      send('POST', '/auth/password/forgot', { email }, acceptedResponseSchema),
    resetPassword: (token, password) =>
      sendEmpty('POST', '/auth/password/reset', { token, password }),
    changePassword: (currentPassword, newPassword) =>
      sendEmpty('POST', '/auth/password/change', { currentPassword, newPassword }),
    beginMfaEnrollment: () =>
      send('POST', '/auth/mfa/enrollment', undefined, mfaEnrollmentResponseSchema),
    confirmMfaEnrollment: (code) =>
      send('POST', '/auth/mfa/enrollment/confirm', { code }, mfaRecoveryCodesResponseSchema),
    verifyMfa: (code) => send('POST', '/auth/mfa/verify', { code }, loginResponseSchema),
    disableMfa: (proof) => sendEmpty('POST', '/auth/mfa/disable', proofBody(proof)),
    regenerateRecoveryCodes: (proof) =>
      send(
        'POST',
        '/auth/mfa/recovery-codes/regenerate',
        proofBody(proof),
        mfaRecoveryCodesResponseSchema,
      ),

    listTenants: () =>
      get(
        tenants,
        pluck(tenantListResponseSchema, (response) => response['tenants']),
      ),
    createTenant: (input) => send('POST', tenants, input, tenantSummarySchema),
    getTenant: (tenantId) => get(tenantPath(tenantId), tenantSummarySchema),
    updateTenant: (tenantId, input) =>
      send('PATCH', tenantPath(tenantId), updateTenantBody(input), tenantSummarySchema),
    suspendTenant: (tenantId) =>
      send('POST', `${tenantPath(tenantId)}/suspend`, undefined, tenantSummarySchema),
    reactivateTenant: (tenantId) =>
      send('POST', `${tenantPath(tenantId)}/reactivate`, undefined, tenantSummarySchema),
    listTenantMembers: (tenantId, query) =>
      get(
        `${tenantPath(tenantId)}/members${memberQueryString(query)}`,
        tenantMembersResponseSchema,
      ),
    updateTenantMemberRole: (tenantId, userId, role) =>
      send(
        'PATCH',
        `${tenantPath(tenantId)}/members/${segment(userId)}`,
        { role },
        tenantMemberSchema,
      ),
    removeTenantMember: (tenantId, userId) =>
      sendEmpty('DELETE', `${tenantPath(tenantId)}/members/${segment(userId)}`),

    listWorkspaces: (tenantId) =>
      get(
        `${tenantPath(tenantId)}/workspaces`,
        pluck(workspaceListResponseSchema, (response) => response['workspaces']),
      ),
    createWorkspace: (tenantId, input) =>
      send('POST', `${tenantPath(tenantId)}/workspaces`, input, workspaceDetailResponseSchema),
    getWorkspace: (tenantId, workspaceId) =>
      get(workspacePath(tenantId, workspaceId), workspaceDetailResponseSchema),
    updateWorkspace: (tenantId, workspaceId, input) =>
      send(
        'PATCH',
        workspacePath(tenantId, workspaceId),
        updateWorkspaceBody(input),
        workspaceDetailResponseSchema,
      ),
    archiveWorkspace: (tenantId, workspaceId) =>
      send(
        'POST',
        `${workspacePath(tenantId, workspaceId)}/archive`,
        undefined,
        workspaceDetailResponseSchema,
      ),
    restoreWorkspace: (tenantId, workspaceId) =>
      send(
        'POST',
        `${workspacePath(tenantId, workspaceId)}/restore`,
        undefined,
        workspaceDetailResponseSchema,
      ),
    listWorkspaceMembers: (tenantId, workspaceId) =>
      get(
        `${workspacePath(tenantId, workspaceId)}/members`,
        pluck(workspaceMembersResponseSchema, (response) => response['members']),
      ),
  };
}

/**
 * Copies only the fields that were supplied.
 *
 * Both update schemas are `.strict()` and refine on "a name or a slug is present", so an
 * explicit `undefined` would serialize as an absent key either way — but building the body
 * from present parts keeps that guarantee local instead of relying on `JSON.stringify`.
 */
function updateTenantBody(input: UpdateTenantRequest): Readonly<Record<string, string>> {
  const body: Record<string, string> = {};
  if (input.name !== undefined) {
    body['name'] = input.name;
  }
  if (input.slug !== undefined) {
    body['slug'] = input.slug;
  }
  return body;
}

/** Same rule as `updateTenantBody`, for the workspace profile route. */
function updateWorkspaceBody(input: UpdateWorkspaceRequest): Readonly<Record<string, string>> {
  const body: Record<string, string> = {};
  if (input.name !== undefined) {
    body['name'] = input.name;
  }
  if (input.slug !== undefined) {
    body['slug'] = input.slug;
  }
  return body;
}

/**
 * Sends only the proof that was supplied.
 *
 * `mfaDisableRequestSchema` is `.strict()` and a `null` password is not the same as an absent
 * one, so an empty string must never be forwarded as a value.
 */
function proofBody(proof: MfaProof): Readonly<Record<string, string>> {
  const body: Record<string, string> = {};
  if (proof.password !== undefined && proof.password !== '') {
    body['password'] = proof.password;
  }
  if (proof.code !== undefined && proof.code !== '') {
    body['code'] = proof.code;
  }
  return body;
}
