import { describe, expect, it } from 'vitest';
import {
  createTenantRequestSchema,
  createWorkspaceRequestSchema,
  memberPageQuerySchema,
  MEMBER_PAGE_DEFAULT_LIMIT,
  updateTenantMemberRequestSchema,
  updateTenantRequestSchema,
  updateWorkspaceRequestSchema,
} from '@saas/contracts';
import {
  AUTOMATION_BINDING_STATES,
  assertUnprovisionedBinding,
  isAutomationBindingState,
} from '../../src/tenancy/automation-binding';
import {
  canTransitionMembershipStatus,
  canTransitionTenantStatus,
  canTransitionWorkspaceStatus,
  isActiveOwner,
  refusesOwnerLoss,
  TENANT_OWNER_ROLE,
  TENANT_RECOVERY_ROLE,
} from '../../src/tenancy/lifecycle';
import {
  deriveSlug,
  isSlug,
  normalizeSlug,
  SLUG_BASE_MAX_LENGTH,
  withDisambiguator,
} from '../../src/tenancy/slug';
import { AutomationBindingLockedError } from '../../src/tenancy/tenancy.errors';
import { PERMISSIONS, ROLE_PERMISSIONS, ROLE_IDS } from '../../src/authorization/permissions';

/**
 * The tenant/workspace slice as pure logic: handle derivation, the lifecycle predicates and the
 * invariant that decides whether an owner may be removed.
 *
 * These are the parts that must never be wrong, and none of them needs a database, a request or
 * a clock, so they are tested without any of those. The integration suite
 * (`test/integration/tenancy.test.ts`) covers the other half of every rule here: that the
 * *locked* state a transaction reads agrees with the predicate, and that the HTTP surface
 * applies the schema that the assertions below pin.
 *
 * Rule under test throughout: a refusal must be a refusal. Nothing here may quietly fall back to
 * a plausible-looking value — a wrong slug, a lost owner, or an invented automation project.
 */

describe('slug derivation (TEN-093)', () => {
  it('TEN-093 a derived handle is lowercase, dash-separated and within the database shape rule', () => {
    expect(deriveSlug('Acme Corporation', 'tenant')).toBe('acme-corporation');
    expect(deriveSlug('  Padded   Name  ', 'tenant')).toBe('padded-name');
    expect(deriveSlug('already-a-slug', 'tenant')).toBe('already-a-slug');
    for (const name of ['Acme Corporation', 'Über Werks GmbH', '42', 'x'.repeat(200)]) {
      expect(isSlug(deriveSlug(name, 'tenant'))).toBe(true);
    }
  });

  it('TEN-093 diacritics fold to ASCII and an unusable name falls back to a valid handle', () => {
    // NFKD + combining-mark removal, so `Über` is `uber` rather than `ber` or `-ber`.
    expect(deriveSlug('Über Werks', 'workspace')).toBe('uber-werks');
    expect(deriveSlug('Crème Brûlée', 'workspace')).toBe('creme-brulee');
    expect(deriveSlug('!!!', 'tenant')).toBe('tenant');
    expect(deriveSlug('日本語', 'workspace')).toBe('workspace');
    // A name that folds to a single character cannot satisfy the two-character minimum.
    expect(deriveSlug('A', 'tenant')).toBe('tenant');
    expect(isSlug(deriveSlug('A', 'tenant'))).toBe(true);
  });

  it('TEN-093 a long name is truncated so a disambiguator still fits the column', () => {
    const long = deriveSlug('x'.repeat(200), 'tenant');
    expect(long.length).toBe(SLUG_BASE_MAX_LENGTH);
    const disambiguated = withDisambiguator(long, 'a1b2c3d4');
    expect(disambiguated.length).toBeLessThanOrEqual(63);
    expect(isSlug(disambiguated)).toBe(true);
  });

  it('TEN-093 a disambiguated handle keeps its shape at every boundary length', () => {
    for (const length of [2, 3, 46, 47]) {
      const base = 'a'.repeat(length);
      const candidate = withDisambiguator(base, 'f'.repeat(8));
      expect(isSlug(candidate)).toBe(true);
      expect(candidate.startsWith(`${base}-`)).toBe(true);
    }
  });

  it('a disambiguator with nothing usable is a programming error, not a duplicate attempt', () => {
    expect(() => withDisambiguator('acme', '--')).toThrow(TypeError);
  });

  it('isSlug rejects exactly what the database constraint rejects', () => {
    expect(isSlug('acme')).toBe(true);
    expect(isSlug('acme-2')).toBe(true);
    expect(isSlug('a1')).toBe(true);
    // The stored shape allows an internal or trailing dash (`[a-z0-9][a-z0-9-]{1,62}`), so a
    // handle is only invalid here if the *first* character is not alphanumeric.
    expect(isSlug('acme-')).toBe(true);
    // Uppercase, a leading dash, a single character, and overflow are all refused.
    expect(isSlug('Acme')).toBe(false);
    expect(isSlug('-acme')).toBe(false);
    expect(isSlug('a')).toBe(false);
    expect(isSlug('a'.repeat(64))).toBe(false);
    expect(isSlug('')).toBe(false);
    // Derivation is stricter than the constraint on purpose: it never produces a trailing dash.
    expect(deriveSlug('Acme - ', 'tenant')).toBe('acme');
  });

  it('normalizeSlug stores the form the constraint accepts', () => {
    expect(normalizeSlug('  ACME-Corp ')).toBe('acme-corp');
  });
});

describe('tenant lifecycle transitions (TEN-100, TEN-101)', () => {
  it('TEN-100 suspends and reactivates, and a closed tenant never comes back', () => {
    expect(canTransitionTenantStatus('active', 'suspended')).toBe(true);
    expect(canTransitionTenantStatus('suspended', 'active')).toBe(true);
    // Repeating a transition is not a transition: the caller is told the state already holds.
    expect(canTransitionTenantStatus('active', 'active')).toBe(false);
    expect(canTransitionTenantStatus('suspended', 'suspended')).toBe(false);
    // Closure is terminal and is not in this slice.
    expect(canTransitionTenantStatus('active', 'closed')).toBe(false);
    expect(canTransitionTenantStatus('closed', 'active')).toBe(false);
    expect(canTransitionTenantStatus('closed', 'suspended')).toBe(false);
  });

  it('TEN-101 tenant recovery is an owner act, matching the permission that could close it', () => {
    expect(TENANT_RECOVERY_ROLE).toBe('tenant_owner');
    expect(ROLE_PERMISSIONS[TENANT_RECOVERY_ROLE]).toContain('tenant.close');
    // No other tenant role may close a tenant, so no other role may reverse a suspension.
    for (const role of ROLE_IDS) {
      if (role === TENANT_RECOVERY_ROLE || !role.startsWith('tenant_')) {
        continue;
      }
      expect(ROLE_PERMISSIONS[role]).not.toContain('tenant.close');
    }
  });
});

describe('workspace lifecycle transitions (WSP-119, WSP-122)', () => {
  it('WSP-119 archives and restores, and an operator suspension is unreachable from the tenant API', () => {
    expect(canTransitionWorkspaceStatus('active', 'archived')).toBe(true);
    expect(canTransitionWorkspaceStatus('archived', 'active')).toBe(true);
    expect(canTransitionWorkspaceStatus('archived', 'archived')).toBe(false);
    expect(canTransitionWorkspaceStatus('active', 'active')).toBe(false);
    // `suspended` is an operator state: no tenant-facing route enters or leaves it.
    expect(canTransitionWorkspaceStatus('active', 'suspended')).toBe(false);
    expect(canTransitionWorkspaceStatus('suspended', 'active')).toBe(false);
    expect(canTransitionWorkspaceStatus('suspended', 'archived')).toBe(false);
  });

  it('WSP-122 restoring is the only move an archived workspace allows', () => {
    const allowed = [canTransitionWorkspaceStatus('archived', 'active')];
    expect(allowed).toEqual([true]);
    expect(canTransitionWorkspaceStatus('archived', 'suspended')).toBe(false);
  });
});

describe('membership lifecycle transitions (TEN-110)', () => {
  it('TEN-110 suspends, reinstates and removes, and a removed membership is terminal here', () => {
    expect(canTransitionMembershipStatus('active', 'suspended')).toBe(true);
    expect(canTransitionMembershipStatus('suspended', 'active')).toBe(true);
    expect(canTransitionMembershipStatus('active', 'removed')).toBe(true);
    expect(canTransitionMembershipStatus('suspended', 'removed')).toBe(true);
    // Re-invitation reuses the row, so this surface may not resurrect it (invitations slice).
    expect(canTransitionMembershipStatus('removed', 'active')).toBe(false);
    expect(canTransitionMembershipStatus('removed', 'suspended')).toBe(false);
    expect(canTransitionMembershipStatus('active', 'active')).toBe(false);
    expect(canTransitionMembershipStatus('suspended', 'suspended')).toBe(false);
  });
});

describe('the last-owner invariant (TEN-106, TEN-107, TEN-109)', () => {
  it('TEN-106 only an active owner can be the last owner', () => {
    expect(isActiveOwner({ roleId: TENANT_OWNER_ROLE, status: 'active' })).toBe(true);
    expect(isActiveOwner({ roleId: TENANT_OWNER_ROLE, status: 'suspended' })).toBe(false);
    expect(isActiveOwner({ roleId: TENANT_OWNER_ROLE, status: 'removed' })).toBe(false);
    expect(isActiveOwner({ roleId: 'tenant_admin', status: 'active' })).toBe(false);
  });

  it('TEN-106 removing the final active owner is refused, and only then', () => {
    expect(
      refusesOwnerLoss({
        targetRoleId: TENANT_OWNER_ROLE,
        targetStatus: 'active',
        otherActiveOwners: 0,
      }),
    ).toBe(true);
    expect(
      refusesOwnerLoss({
        targetRoleId: TENANT_OWNER_ROLE,
        targetStatus: 'active',
        otherActiveOwners: 1,
      }),
    ).toBe(false);
    // Demoting a suspended owner does not reduce the active owner set.
    expect(
      refusesOwnerLoss({
        targetRoleId: TENANT_OWNER_ROLE,
        targetStatus: 'suspended',
        otherActiveOwners: 0,
      }),
    ).toBe(false);
    // A non-owner losing their role is never the last owner, however few owners exist.
    expect(
      refusesOwnerLoss({
        targetRoleId: 'tenant_admin',
        targetStatus: 'active',
        otherActiveOwners: 0,
      }),
    ).toBe(false);
    expect(
      refusesOwnerLoss({
        targetRoleId: 'tenant_member',
        targetStatus: 'active',
        otherActiveOwners: 0,
      }),
    ).toBe(false);
  });

  it('TEN-109 the predicate answers from the locked owner count, so concurrency decides it', () => {
    // The same request is allowed or refused depending only on what the lock revealed. That is
    // why the service locks the owner set first and counts second, and why the count is never
    // cached, carried in a claim, or computed outside the transaction.
    const request = { targetRoleId: TENANT_OWNER_ROLE, targetStatus: 'active' } as const;
    expect(refusesOwnerLoss({ ...request, otherActiveOwners: 2 })).toBe(false);
    // …a concurrent operation removed one owner in between…
    expect(refusesOwnerLoss({ ...request, otherActiveOwners: 1 })).toBe(false);
    // …and the last one: now the same request must be refused.
    expect(refusesOwnerLoss({ ...request, otherActiveOwners: 0 })).toBe(true);
  });
});

describe('request schemas as a mass-assignment boundary (TEN-098, WSP-117)', () => {
  it('TEN-098 a tenant profile update cannot carry status, owner, or a tenant id', () => {
    expect(updateTenantRequestSchema.safeParse({ name: 'Renamed' }).success).toBe(true);
    expect(updateTenantRequestSchema.safeParse({ slug: 'renamed' }).success).toBe(true);
    expect(updateTenantRequestSchema.safeParse({ name: 'Renamed', status: 'closed' }).success).toBe(
      false,
    );
    expect(updateTenantRequestSchema.safeParse({ name: 'Renamed', ownerId: 'x' }).success).toBe(
      false,
    );
    expect(updateTenantRequestSchema.safeParse({ name: 'Renamed', tenantId: 'x' }).success).toBe(
      false,
    );
    // An empty update is not an update.
    expect(updateTenantRequestSchema.safeParse({}).success).toBe(false);
  });

  it('TEN-091 a tenant can only be created from a name', () => {
    expect(createTenantRequestSchema.safeParse({ name: 'Acme' }).success).toBe(true);
    expect(createTenantRequestSchema.safeParse({ name: 'Acme', slug: 'acme' }).success).toBe(false);
    expect(createTenantRequestSchema.safeParse({ name: 'Acme', ownerId: 'x' }).success).toBe(false);
    expect(createTenantRequestSchema.safeParse({ name: '' }).success).toBe(false);
  });

  it('WSP-117 a workspace update cannot carry a tenant id', () => {
    expect(updateWorkspaceRequestSchema.safeParse({ name: 'Ops' }).success).toBe(true);
    expect(updateWorkspaceRequestSchema.safeParse({ name: 'Ops', tenantId: 'x' }).success).toBe(
      false,
    );
    expect(updateWorkspaceRequestSchema.safeParse({ tenantId: 'x' }).success).toBe(false);
  });

  it('WSP-112 a workspace cannot be created inside another tenant from the body', () => {
    expect(createWorkspaceRequestSchema.safeParse({ name: 'Ops' }).success).toBe(true);
    expect(createWorkspaceRequestSchema.safeParse({ name: 'Ops', tenantId: 'x' }).success).toBe(
      false,
    );
    expect(createWorkspaceRequestSchema.safeParse({ name: 'Ops', status: 'active' }).success).toBe(
      false,
    );
  });

  it('TEN-107 ownership transfer is not expressible through the member role route', () => {
    expect(updateTenantMemberRequestSchema.safeParse({ role: 'tenant_admin' }).success).toBe(true);
    expect(updateTenantMemberRequestSchema.safeParse({ role: 'tenant_member' }).success).toBe(true);
    // Assigning `tenant_owner` would *be* the transfer flow, so it fails validation here.
    expect(updateTenantMemberRequestSchema.safeParse({ role: 'tenant_owner' }).success).toBe(false);
    // A workspace role cannot be written into a tenant membership.
    expect(updateTenantMemberRequestSchema.safeParse({ role: 'workspace_admin' }).success).toBe(
      false,
    );
  });

  it('TEN-104 member pagination is coerced from the query string and bounded', () => {
    const defaults = memberPageQuerySchema.safeParse({});
    expect(defaults.success && defaults.data).toEqual({
      limit: MEMBER_PAGE_DEFAULT_LIMIT,
      offset: 0,
    });
    const coerced = memberPageQuerySchema.safeParse({ limit: '5', offset: '10' });
    expect(coerced.success && coerced.data).toEqual({ limit: 5, offset: 10 });
    expect(memberPageQuerySchema.safeParse({ limit: '0' }).success).toBe(false);
    expect(memberPageQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(memberPageQuerySchema.safeParse({ offset: '-1' }).success).toBe(false);
    expect(memberPageQuerySchema.safeParse({ limit: '5', page: '2' }).success).toBe(false);
  });
});

describe('the automation binding contract (APB-238)', () => {
  it('APB-238 accepts only the two unprovisioned states and a null project reference', () => {
    expect(AUTOMATION_BINDING_STATES).toEqual(['unassigned', 'not_provisioned']);
    expect(isAutomationBindingState('unassigned')).toBe(true);
    expect(isAutomationBindingState('not_provisioned')).toBe(true);
    expect(isAutomationBindingState('provisioned')).toBe(false);
    expect(isAutomationBindingState('')).toBe(false);

    expect(() =>
      assertUnprovisionedBinding({ state: 'unassigned', externalProjectRef: null }),
    ).not.toThrow();
    expect(() =>
      assertUnprovisionedBinding({ state: 'not_provisioned', externalProjectRef: null }),
    ).not.toThrow();

    // A project reference — even an empty string — is the Phase 5 transition, so it is refused.
    for (const ref of ['project-1', '', '0']) {
      expect(() =>
        assertUnprovisionedBinding({ state: 'unassigned', externalProjectRef: ref }),
      ).toThrow(AutomationBindingLockedError);
    }
    // A provisioned state does not exist in this build, so it cannot be written or read as one.
    expect(() =>
      assertUnprovisionedBinding({ state: 'provisioned', externalProjectRef: null }),
    ).toThrow(AutomationBindingLockedError);
  });
});

describe('route authority for workspace creation (WSP-111)', () => {
  it('WSP-111 workspace.create is held by exactly the roles that hold tenant.update', () => {
    // `TenantGuard` refuses a workspace-scope permission on a route that names no workspace, so
    // the create route declares `tenant.update` and the service asserts `workspace.create`.
    // That substitution is only sound while the two grants cover the same roles: this pins it,
    // so a catalogue change that separates them fails here instead of in production.
    const holders = (permission: string): string[] =>
      ROLE_IDS.filter((role) =>
        (ROLE_PERMISSIONS[role] as readonly string[]).includes(permission),
      ).sort();

    expect(PERMISSIONS).toContain('workspace.create');
    expect(holders('workspace.create')).toEqual(holders('tenant.update'));
    // And the authority is not total: a plain member holds neither.
    expect(holders('workspace.create')).not.toContain('tenant_member');
  });
});
