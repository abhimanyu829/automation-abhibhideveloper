import { vi } from 'vitest';
import type { ApiClientError, ApiResult } from '@/lib/api-client';
import type { SessionClient } from '@/lib/session-client';

/**
 * A `SessionClient` double for component tests.
 *
 * Every method is a stub that fails loudly if a test exercises it without saying what it
 * should answer, so a component test can never pass because a call silently resolved.
 * Methods that matter to the test are overridden by name.
 */

export const UNSTUBBED_FAILURE: ApiClientError = {
  code: 'INTERNAL_ERROR',
  message: 'This call was not stubbed by the test.',
  status: 500,
  requestId: null,
};

async function unStubbed(): Promise<ApiResult<never>> {
  return { ok: false, error: UNSTUBBED_FAILURE };
}

export function stubSessionClient(overrides: Partial<SessionClient> = {}): SessionClient {
  const base = {
    register: vi.fn(unStubbed),
    login: vi.fn(unStubbed),
    logout: vi.fn(unStubbed),
    logoutAll: vi.fn(unStubbed),
    me: vi.fn(unStubbed),
    listSessions: vi.fn(unStubbed),
    revokeSession: vi.fn(unStubbed),
    requestEmailVerification: vi.fn(unStubbed),
    confirmEmailVerification: vi.fn(unStubbed),
    forgotPassword: vi.fn(unStubbed),
    resetPassword: vi.fn(unStubbed),
    changePassword: vi.fn(unStubbed),
    beginMfaEnrollment: vi.fn(unStubbed),
    confirmMfaEnrollment: vi.fn(unStubbed),
    verifyMfa: vi.fn(unStubbed),
    disableMfa: vi.fn(unStubbed),
    regenerateRecoveryCodes: vi.fn(unStubbed),
    listTenants: vi.fn(unStubbed),
    createTenant: vi.fn(unStubbed),
    getTenant: vi.fn(unStubbed),
    updateTenant: vi.fn(unStubbed),
    suspendTenant: vi.fn(unStubbed),
    reactivateTenant: vi.fn(unStubbed),
    listTenantMembers: vi.fn(unStubbed),
    updateTenantMemberRole: vi.fn(unStubbed),
    removeTenantMember: vi.fn(unStubbed),
    listWorkspaces: vi.fn(unStubbed),
    createWorkspace: vi.fn(unStubbed),
    getWorkspace: vi.fn(unStubbed),
    updateWorkspace: vi.fn(unStubbed),
    archiveWorkspace: vi.fn(unStubbed),
    restoreWorkspace: vi.fn(unStubbed),
    listWorkspaceMembers: vi.fn(unStubbed),
  };

  // The literal is structurally complete; the cast only reconciles `require`d parameter
  // types on the individual function signatures.
  return { ...base, ...overrides } as unknown as SessionClient;
}

/** A failure shaped exactly as the transport produces one. */
export function failure(
  code: ApiClientError['code'],
  status: number | null = null,
  details?: readonly { readonly path: string; readonly message: string }[],
): ApiResult<never> {
  return {
    ok: false,
    error: {
      code,
      message: 'Server-provided message.',
      status,
      requestId: 'req-test-0001',
      ...(details === undefined ? {} : { details }),
    },
  };
}
