import { Inject, Injectable } from '@nestjs/common';
import type {
  ActivepiecesConnectionListResponse,
  ActivepiecesConnectionSummary,
} from '@saas/contracts';
import { ActivepiecesAdapter } from './activepieces.adapter';
import { ActivepiecesError } from './activepieces.errors';
import { getRequestId } from '../../common/logging/request-context';
import { AutomationBindingService } from '../../tenancy/automation-binding.service';
import type { WorkspaceContext } from '../../authorization/contexts';

/**
 * Connection metadata, and nothing else.
 *
 * Activepieces owns piece credentials. This service can therefore never return an OAuth token, an
 * API key, or a refresh token, and the way that is guaranteed is structural rather than careful:
 * `toConnectionSummary` builds a new object from an allowlist of four fields, so a vendor record with
 * an `auth` value produces a summary without one. Copying the record and deleting keys would leave
 * the next vendor field free to leak by default.
 *
 * As with flows and runs, the vendor call is absent because the capability is licence-gated. What is
 * implemented is the mapping and the gate — the two things a licensed deployment would change least.
 */
@Injectable()
export class ActivepiecesConnectionsService {
  constructor(
    @Inject(ActivepiecesAdapter) private readonly adapter: ActivepiecesAdapter,
    @Inject(AutomationBindingService) private readonly bindings: AutomationBindingService,
  ) {}

  /** Connections in the workspace's project, as metadata. */
  async list(context: WorkspaceContext): Promise<ActivepiecesConnectionListResponse> {
    const correlationId = getRequestId() ?? null;
    this.adapter.requireCapability('connections', correlationId);

    const binding = await this.bindings.forWorkspace(
      { userId: context.userId, tenantId: context.tenantId },
      context.workspaceId,
    );
    if (binding === null) {
      throw new ActivepiecesError(
        'ACTIVEPIECES_BINDING_MISMATCH',
        'this workspace has no automation binding',
        {
          correlationId,
          detail: 'binding_missing',
        },
      );
    }
    if (!AutomationBindingService.isProvisioned(binding)) {
      throw new ActivepiecesError(
        'ACTIVEPIECES_PROJECT_NOT_PROVISIONED',
        'this workspace has no automation project yet',
        { correlationId, detail: binding.blockedReason ?? binding.state },
      );
    }

    // Reachable only on a licensed, provisioned deployment. There is no connection API client, and no
    // list is invented.
    throw new ActivepiecesError(
      'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
      'connection listing is not available on this deployment',
      { correlationId, detail: 'vendor_operation_not_implemented' },
    );
  }

  /**
   * Maps a vendor connection record to the public summary.
   *
   * Exported as a pure function so the exclusion of secret-bearing fields can be tested directly,
   * without a vendor, a licence, or a database.
   */
  static toConnectionSummary(
    record: Record<string, unknown>,
  ): ActivepiecesConnectionSummary | null {
    const id = typeof record['id'] === 'string' ? record['id'] : null;
    if (id === null || !/^[A-Za-z0-9_-]{8,64}$/u.test(id)) {
      return null;
    }
    const displayName =
      typeof record['displayName'] === 'string' ? record['displayName'].slice(0, 256) : '';
    const pieceName =
      typeof record['pieceName'] === 'string' ? record['pieceName'].slice(0, 128) : null;
    // `status` is the vendor's own vocabulary; anything that is not literally `ACTIVE` is not called
    // healthy, because "probably fine" is not a state this product reports.
    const healthy = record['status'] === 'ACTIVE';
    return { id, displayName, pieceName, healthy };
  }
}
