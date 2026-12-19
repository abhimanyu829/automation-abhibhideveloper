import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  activepiecesCapabilitiesResponseSchema,
  activepiecesConnectionListResponseSchema,
  activepiecesEmbedSessionResponseSchema,
  activepiecesFlowListQuerySchema,
  activepiecesFlowListResponseSchema,
  activepiecesFlowSummarySchema,
  activepiecesIdSchema,
  activepiecesRunListQuerySchema,
  activepiecesRunListResponseSchema,
  activepiecesRunSummarySchema,
  activepiecesStatusResponseSchema,
  type ActivepiecesCapabilitiesResponse,
  type ActivepiecesConnectionListResponse,
  type ActivepiecesEmbedSessionResponse,
  type ActivepiecesFlowListQuery,
  type ActivepiecesFlowListResponse,
  type ActivepiecesFlowSummary,
  type ActivepiecesRunListQuery,
  type ActivepiecesRunListResponse,
  type ActivepiecesRunSummary,
  type ActivepiecesStatusResponse,
} from '@saas/contracts';
import { AuthGuard } from '../../auth/auth.guard';
import { CsrfGuard } from '../../auth/csrf';
import { RateLimitService } from '../../auth/rate-limit.service';
import { rateLimited } from '../../auth/auth-errors';
import { AUTHORIZATION_GUARDS } from '../../authorization/authorization.module';
import type { WorkspaceContext } from '../../authorization/contexts';
import {
  CurrentWorkspaceContext,
  RequirePermission,
  TenantScoped,
} from '../../authorization/decorators';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { ActivepiecesWorkspaceService } from './activepieces.workspace.service';
import { ActivepiecesWorkflowService } from './activepieces.workflow.service';
import { ActivepiecesConnectionsService } from './activepieces.connections.service';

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
    @Inject(ActivepiecesWorkflowService) private readonly workflows: ActivepiecesWorkflowService,
    @Inject(ActivepiecesConnectionsService)
    private readonly connections: ActivepiecesConnectionsService,
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
  ) {}

  @Get('capabilities')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({ summary: 'List the automation capabilities of this deployment' })
  @ApiResponse({ status: 200, description: 'Capability registry, including licence-gated entries' })
  capabilities(
    @CurrentWorkspaceContext() _context: WorkspaceContext,
  ): ActivepiecesCapabilitiesResponse {
    return activepiecesCapabilitiesResponseSchema.parse(this.automation.capabilities());
  }

  @Get('status')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({ summary: 'Report automation reachability, licence state, and binding state' })
  @ApiResponse({ status: 200, description: 'Status; unreachable vendor is reported, not raised' })
  async status(
    @CurrentWorkspaceContext() context: WorkspaceContext,
  ): Promise<ActivepiecesStatusResponse> {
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
  async embedSession(
    @CurrentWorkspaceContext() context: WorkspaceContext,
  ): Promise<ActivepiecesEmbedSessionResponse> {
    const decision = await this.rateLimits.consume(
      this.rateLimits.sensitiveBucket('activepieces-embed-session', context.userId, 'workspace'),
    );
    if (!decision.allowed) {
      // A retry hint is returned rather than a bare 429, so a client backs off for the right period.
      throw rateLimited(decision.retryAfterSeconds);
    }
    return activepiecesEmbedSessionResponseSchema.parse(
      await this.automation.embedSession(context),
    );
  }

  // ---------------------------------------------------------------------------------------------
  // Workflow and run routes (Stage 5.6). Every one of them is a refusal on this deployment; the
  // routes exist so the contract has a shape and so the gates are in one place rather than being
  // added later, per route, by whoever needs the feature first.
  // ---------------------------------------------------------------------------------------------

  @Get('flows')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({ summary: 'List workflows in the workspace project' })
  @ApiResponse({ status: 403, description: 'Licence or capability refusal' })
  async listFlows(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Query(new ZodValidationPipe(activepiecesFlowListQuerySchema, 'query'))
    query: ActivepiecesFlowListQuery,
  ): Promise<ActivepiecesFlowListResponse> {
    return activepiecesFlowListResponseSchema.parse(await this.workflows.listFlows(context, query));
  }

  @Get('flows/:flowId')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({ summary: 'Read one workflow’s metadata' })
  @ApiResponse({ status: 403, description: 'Licence or capability refusal' })
  async getFlow(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Param('flowId', new ZodValidationPipe(activepiecesIdSchema, 'flowId')) flowId: string,
  ): Promise<ActivepiecesFlowSummary> {
    return activepiecesFlowSummarySchema.parse(await this.workflows.getFlow(context, flowId));
  }

  @Get('runs')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({ summary: 'List runs in the workspace project' })
  @ApiResponse({ status: 403, description: 'Licence or capability refusal' })
  async listRuns(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Query(new ZodValidationPipe(activepiecesRunListQuerySchema, 'query'))
    query: ActivepiecesRunListQuery,
  ): Promise<ActivepiecesRunListResponse> {
    const flowId = query.flowId ?? null;
    return activepiecesRunListResponseSchema.parse(await this.workflows.listRuns(context, flowId));
  }

  @Get('runs/:runId')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({ summary: 'Read one run’s status and timing' })
  @ApiResponse({ status: 403, description: 'Licence or capability refusal' })
  async getRun(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Param('runId', new ZodValidationPipe(activepiecesIdSchema, 'runId')) runId: string,
  ): Promise<ActivepiecesRunSummary> {
    return activepiecesRunSummarySchema.parse(await this.workflows.getRun(context, runId));
  }

  @Post('flows/:flowId/activate')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.update')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Activate a workflow (blocked until Phase 3 Gate E passes)' })
  @ApiResponse({ status: 403, description: 'Licence refusal' })
  @ApiResponse({ status: 409, description: 'Activation disabled, or Phase 3 ingress not ready' })
  async activateFlow(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Param('flowId', new ZodValidationPipe(activepiecesIdSchema, 'flowId')) flowId: string,
  ): Promise<never> {
    return this.workflows.activate(context, flowId);
  }

  @Post('flows/:flowId/deactivate')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.update')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Deactivate a workflow' })
  @ApiResponse({ status: 403, description: 'Licence or capability refusal' })
  async deactivateFlow(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Param('flowId', new ZodValidationPipe(activepiecesIdSchema, 'flowId')) flowId: string,
  ): Promise<never> {
    return this.workflows.deactivate(context, flowId);
  }

  @Get('connections')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({ summary: 'List connection metadata for the workspace project' })
  @ApiResponse({ status: 403, description: 'Licence or capability refusal' })
  @ApiResponse({ status: 200, description: 'Metadata only: no credential is ever returned' })
  async listConnections(
    @CurrentWorkspaceContext() context: WorkspaceContext,
  ): Promise<ActivepiecesConnectionListResponse> {
    return activepiecesConnectionListResponseSchema.parse(await this.connections.list(context));
  }
}
