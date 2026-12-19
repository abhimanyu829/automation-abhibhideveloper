import { describe, expect, it, vi } from 'vitest';
import type { WorkspaceContext } from '../../src/authorization/contexts';
import { ActivepiecesError } from '../../src/integrations/activepieces/activepieces.errors';
import { ActivepiecesConnectionsService } from '../../src/integrations/activepieces/activepieces.connections.service';

/**
 * Stage 5.7 — connection metadata, and the guarantee that no credential can enter it.
 *
 * The mapping is a pure function, so the security property is testable without a vendor, a licence,
 * or a database: whatever the vendor record contains, the summary contains exactly four fields.
 */

const context: WorkspaceContext = {
  kind: 'workspace',
  userId: '11111111-1111-4111-8111-111111111111',
  tenantId: '22222222-2222-4222-8222-222222222222',
  tenantRole: 'tenant_owner',
  workspaceId: '33333333-3333-4333-8333-333333333333',
  workspaceRole: 'workspace_admin',
  workspaceStatus: 'active',
  tenantPermissions: new Set(['tenant.read']),
  permissions: new Set(['workspace.read']),
};

/** A vendor connection record as the vendor ships it: `value.auth` is the credential. */
const vendorRecord = {
  id: 'conn_abcdefgh1234',
  displayName: 'Acme Slack',
  pieceName: '@activepieces/piece-slack',
  status: 'ACTIVE',
  auth: {
    type: 'OAUTH2',
    access_token: 'xoxb-not-a-real-token',
    refresh_token: 'not-a-real-refresh',
  },
  value: { access_token: 'xoxb-not-a-real-token' },
  ownerId: 'internal-user-id',
};

describe('connection metadata mapping', () => {
  it('P5-155/P5-156 returns an allowlisted summary and no auth material', () => {
    const summary = ActivepiecesConnectionsService.toConnectionSummary(vendorRecord);
    expect(summary).not.toBeNull();
    expect(Object.keys(summary ?? {}).sort()).toEqual([
      'displayName',
      'healthy',
      'id',
      'pieceName',
    ]);
    // Neither the serialized summary nor any nested value may contain the credential material.
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toMatch(/access_token|refresh_token|not-a-real|xoxb|ownerId/u);
  });

  it('P5-148 never reports a connection as healthy on a guess', () => {
    expect(
      ActivepiecesConnectionsService.toConnectionSummary({ ...vendorRecord, status: 'ACTIVE' })
        ?.healthy,
    ).toBe(true);
    for (const status of ['ERROR', 'active', 'UNKNOWN', undefined]) {
      const record: Record<string, unknown> = { ...vendorRecord };
      if (status === undefined) {
        delete record['status'];
      } else {
        record['status'] = status;
      }
      expect(
        ActivepiecesConnectionsService.toConnectionSummary(record)?.healthy,
        String(status),
      ).toBe(false);
    }
  });

  it('P5-154 refuses a record without a usable opaque id', () => {
    // A connection id is an identifier, not a credential: an unusable one is dropped rather than
    // passed through, because a client would otherwise get a reference it cannot use correctly.
    for (const id of ['', 'short', 'has space', '../../etc/passwd', 'x'.repeat(65), null]) {
      expect(
        ActivepiecesConnectionsService.toConnectionSummary({ ...vendorRecord, id }),
        String(id),
      ).toBeNull();
    }
  });

  it('P5-153/P5-164 refuses to list connections while the capability is closed', async () => {
    const adapter = {
      requireCapability: vi.fn(() => {
        throw new ActivepiecesError('ACTIVEPIECES_FEATURE_NOT_LICENSED', 'no licence', {
          correlationId: 'c',
        });
      }),
    };
    const bindings = { forWorkspace: vi.fn(async () => null) };
    const service = new ActivepiecesConnectionsService(adapter as never, bindings as never);
    await expect(service.list(context)).rejects.toMatchObject({
      code: 'ACTIVEPIECES_FEATURE_NOT_LICENSED',
    });
    // The binding is not even read: a closed capability cannot cause database work either.
    expect(bindings.forWorkspace).not.toHaveBeenCalled();
  });
});
