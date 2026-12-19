import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { DatabaseService } from '../database/database.service';
import { withTransaction, type RequestScope } from '../database/transaction';
import {
  generateExternalUserId,
  generateIdentityRowId,
  mapSaasRoleToVendorRole,
  type VendorProjectRole,
} from '../integrations/activepieces/activepieces.role-mapping';

/**
 * Durable mapping between a workspace member and the opaque identifier that will represent them in
 * Activepieces.
 *
 * Why this exists before a licensed adapter does: the identifier has to be *stable* before anything
 * uses it. Deriving it from an email address breaks when the address changes; deriving it from a
 * user id leaks our internal identifier and ties the vendor identity to a record we may delete.
 * Persisting an opaque value once means a future provisioning step reuses it instead of inventing a
 * second identity and orphaning the first.
 *
 * What it must never do: claim a provisioned environment. There is no `provisioned` state, and every
 * method returns `state: 'pending'` until a licensed adapter exists to change that.
 */

export interface ExternalIdentity {
  readonly id: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly externalUserId: string;
  readonly state: 'pending' | 'disabled';
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface IdentityRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly workspace_id: string;
  readonly user_id: string;
  readonly external_user_id: string;
  readonly state: string;
  readonly created_at: Date;
  readonly updated_at: Date;
}

interface QueryableClient {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: unknown[] }>;
}

function toIdentity(row: IdentityRow): ExternalIdentity {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    externalUserId: row.external_user_id,
    state: row.state === 'disabled' ? 'disabled' : 'pending',
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

@Injectable()
export class AutomationIdentityService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Returns the member's identity for a workspace, creating it if absent.
   *
   * Idempotent under concurrency: two callers racing produce one row because
   * `on conflict (workspace_id, user_id) do nothing` serialises them at the database, and the
   * follow-up read returns whichever row won. The loser does not get a different identifier.
   */
  async ensureIdentity(
    scope: RequestScope,
    workspaceId: string,
    userId: string,
  ): Promise<ExternalIdentity> {
    return await this.inScope(scope, async (client) => {
      const inserted = await client.query(
        `insert into automation_external_identities
           (id, tenant_id, workspace_id, user_id, external_user_id, state)
         values ($1, $2, $3, $4, $5, 'pending')
         on conflict (workspace_id, user_id) do nothing
         returning id`,
        [generateIdentityRowId(), scope.tenantId, workspaceId, userId, generateExternalUserId()],
      );
      const created = inserted.rows.length > 0;
      const rows = await client.query(
        `select id, tenant_id, workspace_id, user_id, external_user_id, state, created_at, updated_at
           from automation_external_identities
          where workspace_id = $1 and user_id = $2`,
        [workspaceId, userId],
      );
      const row = rows.rows[0] as IdentityRow | undefined;
      if (row === undefined) {
        // Unreachable with a correct policy: the insert above either succeeded or found a conflict.
        // A missing row means the tenant context did not match, which is a refusal, not a no-op.
        throw new Error('external identity could not be resolved in this tenant context');
      }
      if (created) {
        // A mapping decision is an auditable act even when it is automatic (`P5-196`). Detached, so a
        // caller that later rolls back still leaves the trail; the metadata carries the provider and
        // the state only — never the member's address, and never the external identifier itself,
        // which is a reference another system trusts.
        this.audit.recordDetached({
          action: 'automation.identity.created',
          outcome: 'success',
          actorId: userId,
          tenantId: scope.tenantId,
          targetType: 'workspace',
          targetId: workspaceId,
          metadata: { provider: 'activepieces', state: 'pending' },
        });
      }
      return toIdentity(row);
    });
  }

  /** Lists the identities of one workspace. Never crosses a tenant boundary: RLS decides. */
  async listIdentities(
    scope: RequestScope,
    workspaceId: string,
  ): Promise<readonly ExternalIdentity[]> {
    return await this.inScope(scope, async (client) => {
      const rows = await client.query(
        `select id, tenant_id, workspace_id, user_id, external_user_id, state, created_at, updated_at
           from automation_external_identities
          where workspace_id = $1
          order by created_at, id`,
        [workspaceId],
      );
      return (rows.rows as IdentityRow[]).map(toIdentity);
    });
  }

  /**
   * Disables a member's identity instead of deleting it.
   *
   * History survives (P5-050), and the identifier cannot be reissued to a different member. A
   * re-instated member reuses the same external identity, which is what keeps their future vendor
   * record continuous.
   */
  async disableIdentity(scope: RequestScope, workspaceId: string, userId: string): Promise<void> {
    await this.inScope(scope, async (client) => {
      await client.query(
        `update automation_external_identities
            set state = 'disabled', updated_at = now()
          where workspace_id = $1 and user_id = $2 and state <> 'disabled'`,
        [workspaceId, userId],
      );
    });
  }

  /**
   * The vendor role this member should hold, or `null` when the vendor model cannot express their
   * permission (in which case no embed session may be issued for them).
   *
   * Pure delegation to the mapping function: the mapping is a policy decision and lives in one
   * place, not in every caller.
   */
  vendorRoleFor(saasRole: string): VendorProjectRole | null {
    return mapSaasRoleToVendorRole(saasRole);
  }

  private async inScope<T>(
    scope: RequestScope,
    run: (client: QueryableClient) => Promise<T>,
  ): Promise<T> {
    const client = await this.database.connect();
    try {
      return await withTransaction(client, scope, async (tx) =>
        run(tx as unknown as QueryableClient),
      );
    } finally {
      client.release();
    }
  }
}
