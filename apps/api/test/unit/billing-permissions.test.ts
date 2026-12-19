import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  createPlatformContext,
  createTenantContext,
  createWorkspaceContext,
  evaluatePermission,
} from '../../src/authorization/contexts';
import {
  PERMISSIONS,
  PLATFORM_ROLES,
  ROLE_PERMISSIONS,
  TENANT_ROLES,
  WORKSPACE_ROLES,
} from '../../src/authorization/permissions';

const platformBilling = PERMISSIONS.filter((p) => p.startsWith('platform.billing.'));
const tenantBilling = PERMISSIONS.filter((p) => p.startsWith('tenant.billing.'));

const tenantRole = fc.constantFrom(...TENANT_ROLES);
const workspaceRole = fc.option(fc.constantFrom(...WORKSPACE_ROLES), { nil: null });
const platformRole = fc.constantFrom(...PLATFORM_ROLES);

function tenantCtx(role: (typeof TENANT_ROLES)[number]) {
  return createTenantContext({
    userId: 'u',
    tenantId: 't',
    tenantRole: role,
    permissions: ROLE_PERMISSIONS[role],
  });
}

function workspaceCtx(
  role: (typeof TENANT_ROLES)[number],
  wsRole: (typeof WORKSPACE_ROLES)[number] | null,
) {
  return createWorkspaceContext({
    userId: 'u',
    tenantId: 't',
    workspaceId: 'w',
    tenantRole: role,
    tenantPermissions: ROLE_PERMISSIONS[role],
    workspaceRole: wsRole,
    workspaceStatus: 'active',
  });
}

describe('Property 5: Tenant roles never satisfy platform billing permissions', () => {
  it('catalogue contains the platform and tenant billing permissions', () => {
    expect(platformBilling.length).toBe(5);
    expect(tenantBilling.length).toBe(2);
  });

  it('**Property 5** **Validates: Requirements 4.2, 4.8** tenant and workspace contexts are denied with scope_mismatch', async () => {
    await fc.assert(
      fc.property(
        tenantRole,
        workspaceRole,
        fc.constantFrom(...platformBilling),
        (role, wsRole, permission) => {
          for (const ctx of [tenantCtx(role), workspaceCtx(role, wsRole)]) {
            const verdict = evaluatePermission(ctx, permission);
            expect(verdict).toEqual({ ok: false, reason: 'scope_mismatch' });
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('**Property 5** **Validates: Requirements 4.2, 4.8** platform role is allowed iff its grants contain the permission', async () => {
    await fc.assert(
      fc.property(platformRole, fc.constantFrom(...platformBilling), (role, permission) => {
        const ctx = createPlatformContext({
          userId: 'u',
          platformRole: role,
          permissions: ROLE_PERMISSIONS[role],
        });
        const verdict = evaluatePermission(ctx, permission);
        expect(verdict.ok).toBe(ROLE_PERMISSIONS[role].includes(permission));
      }),
      { numRuns: 200 },
    );
  });

  it('**Property 5** **Validates: Requirements 4.2, 4.8** tenant.billing.* is allowed only for tenant_owner and tenant_admin', async () => {
    await fc.assert(
      fc.property(
        tenantRole,
        workspaceRole,
        fc.constantFrom(...tenantBilling),
        (role, wsRole, permission) => {
          const expected = role === 'tenant_owner' || role === 'tenant_admin';
          expect(evaluatePermission(tenantCtx(role), permission).ok).toBe(expected);
          expect(evaluatePermission(workspaceCtx(role, wsRole), permission).ok).toBe(expected);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('platform contexts never satisfy tenant.billing.*', async () => {
    await fc.assert(
      fc.property(platformRole, fc.constantFrom(...tenantBilling), (role, permission) => {
        const ctx = createPlatformContext({
          userId: 'u',
          platformRole: role,
          permissions: ROLE_PERMISSIONS[role],
        });
        expect(evaluatePermission(ctx, permission)).toEqual({
          ok: false,
          reason: 'scope_mismatch',
        });
      }),
      { numRuns: 100 },
    );
  });
});
