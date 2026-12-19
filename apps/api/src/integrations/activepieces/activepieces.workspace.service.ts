import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import type {
  ActivepiecesCapabilitiesResponse,
  ActivepiecesEmbedSessionResponse,
  ActivepiecesStatusResponse,
} from '@saas/contracts';
import { ROOT_LOGGER } from '../../common/logging/logging.module';
import { AuditService } from '../../audit/audit.service';
import { getRequestId } from '../../common/logging/request-context';
import { AutomationBindingService } from '../../tenancy/automation-binding.service';
import { AutomationIdentityService } from '../../tenancy/automation-identity.service';
import type { WorkspaceContext } from '../../authorization/contexts';
import { ActivepiecesAdapter } from './activepieces.adapter';
import { ActivepiecesError } from './activepieces.errors';
import { ActivepiecesEmbedSessionService } from './activepieces.embed-session.service';
import { ACTIVEPIECES_CONFIG, type ActivepiecesResolvedConfig } from './activepieces.tokens';
import {
  PINNED_ACTIVEPIECES_VERSION,
  PINNED_EMBED_SDK_VERSION,
  type ActivepiecesConfig,
} from './activepieces.config';
import { mapSaasRoleToVendorRole } from './activepieces.role-mapping';

/**
 * The workspace-facing automation surface.
 *
 * This is where the Phase 5 request path from the brief becomes real: an authenticated workspace
 * context comes in, the binding is read inside tenant scope, the capability gate decides, and only
 * then is anything minted. The failure this layer exists to prevent is a handler that mints a token
 * because a *button* was pressed.
 *
 * With no licence confirmed, `embedSession` refuses before it looks at a binding, a key, or a
 * secret, and writes an audit event recording the refusal. That refusal is the deployment's current
 * behaviour, so it is the path with the most test coverage rather than the least.
 */
@Injectable()
export class ActivepiecesWorkspaceService {
  private readonly logger: Logger;
  private readonly config: ActivepiecesConfig;

  constructor(
    @Inject(ActivepiecesAdapter) private readonly adapter: ActivepiecesAdapter,
    @Inject(ActivepiecesEmbedSessionService)
    private readonly embedSessions: ActivepiecesEmbedSessionService,
    @Inject(AutomationBindingService) private readonly bindings: AutomationBindingService,
    @Inject(AutomationIdentityService) private readonly identities: AutomationIdentityService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ACTIVEPIECES_CONFIG) resolved: ActivepiecesResolvedConfig,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
  ) {
    this.config = resolved.config;
    this.logger = rootLogger.child({ component: 'activepieces-workspace' });
  }

  /** The capability registry, as the server computed it. Never inferred from a health check. */
  capabilities(): ActivepiecesCapabilitiesResponse {
    const snapshot = this.adapter.capabilities();
    return {
      version: PINNED_ACTIVEPIECES_VERSION,
      edition: null,
      licenceConfirmed: this.embedSessionsLicence(),
      phase3IngressReady: this.config.phase3IngressReady,
      capabilities: snapshot.map((entry) => ({
        id: entry.id,
        state: entry.state,
        detail: entry.detail,
      })),
    };
  }

  /**
   * Workspace automation status: what is reachable, what is licensed, and what the binding says.
   *
   * The health probe is the one vendor call made here, and it is a bounded read. Everything else is
   * local state, so a customer can tell "the vendor is down" from "we are not licensed" without
   * either one masking the other.
   */
  async status(context: WorkspaceContext): Promise<ActivepiecesStatusResponse> {
    const correlationId = getRequestId() ?? null;
    const health = await this.adapter.probe(correlationId);
    const binding = await this.bindings.forWorkspace(
      { userId: context.userId, tenantId: context.tenantId },
      context.workspaceId,
    );
    const embed = await this.embedSessions.readiness(correlationId);
    return {
      version: PINNED_ACTIVEPIECES_VERSION,
      reachable: health.reachable,
      healthy: health.healthy,
      latencyMs: Math.max(0, Math.round(health.latencyMs)),
      licenceConfirmed: this.embedSessionsLicence(),
      phase3IngressReady: this.config.phase3IngressReady,
      binding: {
        state: binding?.state ?? 'unassigned',
        provisioned: AutomationBindingService.isProvisioned(binding),
      },
      embed: {
        available: embed.available,
        refusalCode: embed.refusalCode,
        keyId: embed.keyId,
        origin: this.config.publicEmbedUrl,
      },
    };
  }

  /**
   * Mints an embed session for the calling user in this workspace, or refuses.
   *
   * Order matters and is enforced downstream as well:
   *  1. licence/capability gate (inside the embed service, before any key lookup);
   *  2. the workspace must have a binding â€” a workspace without one has no project to embed;
   *  3. the caller's SaaS role must map to a vendor role; a role with no mapping gets no token;
   *  4. the external identity for this member is resolved (creating it if absent, which is
   *     idempotent);
   *  5. the binder's project reference must exist â€” today it never does, because provisioning is
   *     licence-gated, and that refusal is reported as `ACTIVEPIECES_PROJECT_NOT_PROVISIONED`.
   */
  async embedSession(context: WorkspaceContext): Promise<ActivepiecesEmbedSessionResponse> {
    const correlationId = getRequestId() ?? null;
    const audit = (
      outcome: 'success' | 'denied' | 'failure',
      reason: string | null,
    ): Promise<void> =>
      this.audit.recordDetached({
        action: 'automation.embed_session.requested',
        outcome,
        actorId: context.userId,
        tenantId: context.tenantId,
        workspaceId: context.workspaceId,
        targetType: 'activepieces_embed_session',
        targetId: null,
        reason,
        requestId: correlationId,
        metadata: { sdkVersion: PINNED_EMBED_SDK_VERSION },
      });

    // A tenant owner holds no workspace membership row: their access comes from
    // `tenant.workspaces.admin_all`. Mapping only `workspaceRole` would refuse the one role that
    // certainly may author, so the central mapping function is asked about both.
    const vendorRole = mapSaasRoleToVendorRole(context.workspaceRole ?? context.tenantRole);
    if (vendorRole === null) {
      // The iframe is not the authority: a role the vendor cannot express gets no session at all.
      await audit('denied', 'role_not_mappable');
      throw new ActivepiecesError(
        'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
        'this role has no builder access',
        {
          correlationId,
          detail: 'role_not_mappable',
        },
      );
    }

    // The licence gate runs before the binding is read. Ordering is the whole point: with no licence
    // this deployment must report the commercial refusal, not the downstream consequence of it â€”
    // `PROJECT_NOT_PROVISIONED` would describe a missing project that nothing here can create.
    this.adapter.requireCapability('embed_session', correlationId);

    const binding = await this.bindings.forWorkspace(
      { userId: context.userId, tenantId: context.tenantId },
      context.workspaceId,
    );
    if (binding === null) {
      await audit('denied', 'binding_missing');
      throw new ActivepiecesError(
        'ACTIVEPIECES_BINDING_MISMATCH',
        'this workspace has no automation binding',
        {
          correlationId,
          detail: 'binding_missing',
        },
      );
    }

    // The identity is created lazily so that an authorized member has a stable external id even
    // before provisioning exists. It is idempotent, so a retry cannot mint a second identity.
    const identity = await this.identities.ensureIdentity(
      { userId: context.userId, tenantId: context.tenantId },
      context.workspaceId,
      context.userId,
    );

    if (!AutomationBindingService.isProvisioned(binding)) {
      await audit('denied', 'project_not_provisioned');
      throw new ActivepiecesError(
        'ACTIVEPIECES_PROJECT_NOT_PROVISIONED',
        'this workspace has no automation project yet',
        {
          correlationId,
          detail: binding.blockedReason ?? binding.state,
        },
      );
    }

    try {
      const session = await this.embedSessions.mint({
        externalProjectId: binding.externalProjectRef as string,
        externalUserId: identity.externalUserId,
        role: vendorRole,
        firstName: '',
        lastName: '',
        correlationId,
      });
      await audit('success', null);
      return {
        token: session.token,
        kid: session.kid,
        expiresAt: session.expiresAt.toISOString(),
        role: session.claims.role,
      };
    } catch (error) {
      const code =
        error instanceof ActivepiecesError ? error.code : 'ACTIVEPIECES_REQUEST_REJECTED';
      await audit('denied', code);
      this.logger.info(
        { code, workspaceId: context.workspaceId, correlationId },
        'Refused an embed session',
      );
      throw error;
    }
  }

  private embedSessionsLicence(): boolean {
    // The registry is the single source of truth; asking it beats re-reading the environment here.
    const entry = this.adapter.capabilities().find((candidate) => candidate.id === 'embed_session');
    return entry !== undefined && entry.state === 'AVAILABLE';
  }
}
