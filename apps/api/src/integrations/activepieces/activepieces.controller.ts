import { Controller, Get, HttpCode, HttpStatus, Inject, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  activepiecesCapabilitiesResponseSchema,
  activepiecesEmbedSessionResponseSchema,
  activepiecesStatusResponseSchema,
  type ActivepiecesCapabilitiesResponse,
  type ActivepiecesEmbedSessionResponse,
  type ActivepiecesStatusResponse,
} from '@saas/contracts';
import { AuthGuard } from '../../auth/auth.guard';
import { CsrfGuard } from '../../auth/csrf';
import { RateLimitService } from '../../auth/rate-limit.service';
import { rateLimited } from '../../auth/auth-errors';
import { AUTHORIZATION_GUARDS } from '../../authorization/authorization.module';
import type { WorkspaceContext } from '../../authorization/contexts';
import { CurrentWorkspaceContext, RequirePermission, TenantScoped } from '../../authorization/decorators';
import { ActivepiecesWorkspaceService } from './activepieces.workspace.service';

/**
 * The workspace automation surface.
 *
 * Mounted under the tenant *and* the workspace, matching the Phase 4 convention, so `TenantGuard`
 * resolves both selectors against the caller's own memberships before a handler runs. The brief
 * proposed `/workspaces/:workspaceId/activepieces/...`; the effective path here is
 * `/tenants/:tenantId/workspaces/:workspaceId/activepieces/...`, which is the same resource with
 * the containment visible in the route. That deviation is recorded in `docs/phase-5/api-contract.md`.
 *
 * Three routes, and no more:
 *  - `GET capabilities` — what this deployment can do, stated in the registry's own vocabulary;
 *  - `GET status` — reachability, licence, binding, and the embed origin, all server-derived;
 *  - `POST embed-session` — the only route that could mint a credential, and the only one that
 *    requires CSRF plus a rate limit plus an audit record.
 *
 * There is deliberately no proxy route. A client cannot ask this controller to reach an arbitrary
 * vendor path, and the workspace is always resolved from the session, never from the body.
 */
@ApiTags('activepieces')
@Controller('tenants/:tenantId/workspaces/:workspaceId/activepieces')
export class ActivepiecesController {
  constructor(
    @Inject(ActivepiecesWorkspaceService) private readonly automation: ActivepiecesWorkspaceService,
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
  ) {}

  @Get('capabilities')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({ summary: 'List the automation capabilities of this deployment' })
  @ApiResponse({ status: 200, description: 'Capability registry, including licence-gated entries' })
  capabilities(@CurrentWorkspaceContext() _context: WorkspaceContext): ActivepiecesCapabilitiesResponse {
    return activepiecesCapabilitiesResponseSchema.parse(this.automation.capabilities());
  }

  @Get('status')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({ summary: 'Report automation reachability, licence state, and binding state' })
  @ApiResponse({ status: 200, description: 'Status; unreachable vendor is reported, not raised' })
  async status(@CurrentWorkspaceContext() context: WorkspaceContext): Promise<ActivepiecesStatusResponse> {
    return activepiecesStatusResponseSchema.parse(await this.automation.status(context));
  }

  @Post('embed-session')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  // Authoring is a write: readers may look at the builder's status but may not obtain a session that
  // lets the vendor's UI change anything. `workspace.update` is held by admins and editors only.
  @RequirePermission('workspace.update')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mint a short-lived embed session for the calling member' })
  @ApiResponse({ status: 200, description: 'Short-lived token and its signing key id' })
  @ApiResponse({ status: 403, description: 'Licence, capability, or role refusal' })
  @ApiResponse({ status: 429, description: 'Rate limited' })
  async embedSession(@CurrentWorkspaceContext() context: WorkspaceContext): Promise<ActivepiecesEmbedSessionResponse> {
    const decision = await this.rateLimits.consume(
      this.rateLimits.sensitiveBucket('activepieces-embed-session', context.userId, 'workspace'),
    );
    if (!decision.allowed) {
      // A retry hint is returned rather than a bare 429, so a client backs off for the right period.
      throw rateLimited(decision.retryAfterSeconds);
    }
    return activepiecesEmbedSessionResponseSchema.parse(await this.automation.embedSession(context));
  }
}
