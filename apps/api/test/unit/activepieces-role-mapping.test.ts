import { describe, expect, it } from 'vitest';
import {
  generateExternalUserId,
  isExternalUserId,
  mapSaasRoleToVendorRole,
  roleMayUseAutomation,
  VENDOR_PROJECT_ROLES,
} from '../../src/integrations/activepieces/activepieces.role-mapping';

/**
 * The vendor has three project roles; this platform has seven tenant/workspace roles plus three
 * platform roles. The mapping may only ever grant *less* than the SaaS role implies, because the
 * SaaS backend is the authority and the iframe is not.
 */

describe('role mapping', () => {
  it('maps the administering roles to ADMIN', () => {
    expect(mapSaasRoleToVendorRole('tenant_owner')).toBe('ADMIN');
    expect(mapSaasRoleToVendorRole('tenant_admin')).toBe('ADMIN');
    expect(mapSaasRoleToVendorRole('workspace_admin')).toBe('ADMIN');
  });

  it('maps editing to EDITOR and viewing to VIEWER', () => {
    expect(mapSaasRoleToVendorRole('workspace_editor')).toBe('EDITOR');
    expect(mapSaasRoleToVendorRole('workspace_viewer')).toBe('VIEWER');
  });

  it('never grants more vendor privilege than the SaaS role implies', () => {
    // An operator may run flows but not author them, and the vendor has no operator role, so the
    // mapping grants read-only instead of inventing EDITOR authority.
    expect(mapSaasRoleToVendorRole('workspace_operator')).toBe('VIEWER');
    // Tenant membership alone is not access to any workspace's automation.
    expect(mapSaasRoleToVendorRole('tenant_member')).toBeNull();
  });

  it('gives platform staff no customer project role at all', () => {
    for (const role of [
      'platform_super_admin',
      'platform_support_readonly',
      'platform_operations',
    ]) {
      expect(mapSaasRoleToVendorRole(role), role).toBeNull();
    }
  });

  it('returns null for an unknown role rather than guessing', () => {
    for (const role of ['', 'root', 'SUPERUSER', 'workspace_owner', 'admin']) {
      expect(mapSaasRoleToVendorRole(role), role).toBeNull();
      expect(roleMayUseAutomation(role), role).toBe(false);
    }
  });

  it('only ever returns a role the installed release actually has', () => {
    const roles = [
      'tenant_owner',
      'tenant_admin',
      'tenant_member',
      'workspace_admin',
      'workspace_editor',
      'workspace_operator',
      'workspace_viewer',
      'platform_super_admin',
      'platform_support_readonly',
      'platform_operations',
      'unknown_role',
    ];
    for (const role of roles) {
      const mapped = mapSaasRoleToVendorRole(role);
      if (mapped !== null) {
        expect(VENDOR_PROJECT_ROLES).toContain(mapped);
      }
    }
  });
});

describe('external identifiers', () => {
  it('P5-035 generates an opaque prefixed identifier of fixed length', () => {
    const id = generateExternalUserId();
    expect(id).toMatch(/^apu_[0-9a-f]{32}$/u);
    expect(isExternalUserId(id)).toBe(true);
  });

  it('never repeats across many generations', () => {
    const ids = new Set(Array.from({ length: 500 }, () => generateExternalUserId()));
    expect(ids.size).toBe(500);
  });

  it('rejects shapes that would be guessable or derived', () => {
    expect(isExternalUserId('user_1')).toBe(false);
    expect(isExternalUserId('apu_1')).toBe(false);
    expect(isExternalUserId('apu_ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ')).toBe(false);
    expect(isExternalUserId('someone@example.test')).toBe(false);
    expect(isExternalUserId(`apu_${'A'.repeat(32)}`)).toBe(false);
  });
});
