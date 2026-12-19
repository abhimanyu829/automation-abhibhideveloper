import { Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import type { RequestScope } from '../database/transaction';
import { runScoped } from './scoped-transaction';

/**
 * Reads the automation binding for one workspace, inside tenant context.
 *
 * Phase 4 wrote bindings but never needed to read one back, so this is the first reader. It is a
 * read-only service on purpose: every state transition belongs to a migration plus the adapter, and
 * a reader that could also write would be the place someone later "just" fixes a stuck binding by
 * hand.
 *
 * Nothing here can produce a provisioned binding. The Phase 4 constraint still forbids an
 * `external_project_ref` in every state, so `provisioned` can only ever be false until a licensed,
 * reviewed migration changes that — which is why the status endpoint reports the state it read
 * instead of inferring capability from it.
 */

export interface WorkspaceAutomationBinding {
  readonly state: string;
  readonly provider: string;
  readonly externalProjectRef: string | null;
  readonly provisioningBlocked: boolean;
  readonly blockedReason: string | null;
  readonly updatedAt: Date;
}

interface BindingRow {
  state: string;
  provider: string;
  external_project_ref: string | null;
  blocked_reason: string | null;
  updated_at: Date;
}

@Injectable()
export class AutomationBindingService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  /** The binding for a workspace the caller has already been authorized for, or null. */
  async forWorkspace(
    scope: RequestScope,
    workspaceId: string,
  ): Promise<WorkspaceAutomationBinding | null> {
    const rows = await runScoped(
      this.database,
      scope,
      async (tx) =>
        (
          await tx.query<BindingRow>(
            `select state, provider, external_project_ref, blocked_reason, updated_at
             from automation_environment_bindings
            where workspace_id = $1 and tenant_id = $2`,
            [workspaceId, scope.tenantId],
          )
        ).rows,
    );
    const row = rows[0];
    if (row === undefined) {
      return null;
    }
    return {
      state: row.state,
      provider: row.provider,
      externalProjectRef: row.external_project_ref,
      // `provisioning_blocked` is a state, not a column: migration 0007 recorded the reason and
      // deliberately added no boolean flag, so a binding cannot be blocked by flipping a switch.
      provisioningBlocked: row.state === 'provisioning_blocked',
      blockedReason: row.blocked_reason,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Whether a binding names a real vendor project.
   *
   * A state name is not evidence: this asks about the reference itself, because that is the only
   * field an adapter could act on.
   */
  static isProvisioned(binding: WorkspaceAutomationBinding | null): boolean {
    return binding !== null && binding.externalProjectRef !== null;
  }
}
