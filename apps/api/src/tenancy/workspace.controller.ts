import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  addWorkspaceMemberRequestSchema,
  createWorkspaceRequestSchema,
  updateWorkspaceMemberRequestSchema,
  updateWorkspaceRequestSchema,
  workspaceDetailResponseSchema,
  workspaceListResponseSchema,
  workspaceMemberSchema,
  workspaceMembersResponseSchema,
  type AddWorkspaceMemberRequest,
  type CreateWorkspaceRequest,
  type UpdateWorkspaceMemberRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceDetailResponse,
  type WorkspaceListResponse,
  type WorkspaceMember,
  type WorkspaceMembersResponse,
} from '@saas/contracts';
import { AuthGuard } from '../auth/auth.guard';
import { CsrfGuard } from '../auth/csrf';
import { AUTHORIZATION_GUARDS } from '../authorization/authorization.module';
import type { TenantContext, WorkspaceContext } from '../authorization/contexts';
import {
  CurrentTenantContext,
  CurrentWorkspaceContext,
  RequirePermission,
  TenantScoped,
} from '../authorization/decorators';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { WorkspaceService } from './workspace.service';
import { MemberNotFoundError } from './tenancy.errors';

/**
 * The workspace HTTP surface, nested under the tenant that owns it.
 *
 * The path is `/tenants/:tenantId/workspaces/:workspaceId` on purpose: both ids are selectors
 * that `TenantGuard` resolves against the caller's own memberships, and the nesting makes the
 * containment visible in the route rather than implied by a header. A workspace id from another
 * tenant is indistinguishable from one that does not exist (404), which is what stops this
 * surface being a directory of other customers' workspaces.
 *
 * The listing and creation routes are the two that cannot carry a workspace-scope permission
 * decorator: `TenantGuard` refuses a workspace-scope permission on a route that names no
 * workspace (`workspace_selector_required`). Listing requires `tenant.read` and filters by
 * what the caller may actually enter; creation requires `tenant.update` and the service asserts
 * `workspace.create` itself through the same catalogue evaluator.
 */
@ApiTags('workspaces')
@Controller('tenants/:tenantId/workspaces')
export class WorkspaceController {
  constructor(@Inject(WorkspaceService) private readonly workspaces: WorkspaceService) {}

  /**
   * Creates a workspace in the tenant, with its unprovisioned automation binding.
   *
   * `tenant.update` is the decorator (see the class comment); the service asserts
   * `workspace.create` — the same set of roles holds both, and a unit test pins that equality
   * so the catalogue cannot drift out from under this route.
   */
  @Post()
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.update')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a workspace',
    description:
      'The workspace belongs to the tenant in the path — the body has no field that could place it anywhere else. The handle is derived from the name and disambiguated within the tenant. A workspace is born with an `unassigned` automation binding: no Activepieces project exists, and none is invented.',
  })
  @ApiResponse({ status: 201, description: 'The workspace and its automation binding' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR' })
  @ApiResponse({ status: 403, description: 'MEMBERSHIP_REQUIRED or permission denied' })
  async create(
    @CurrentTenantContext() context: TenantContext,
    @Body(new ZodValidationPipe(createWorkspaceRequestSchema)) body: CreateWorkspaceRequest,
  ): Promise<WorkspaceDetailResponse> {
    return workspaceDetailResponseSchema.parse(
      await this.workspaces.createWorkspace(context, { name: body.name }),
    );
  }

  /**
   * The workspaces this caller may enter in the tenant.
   *
   * A tenant administrator sees them all; everybody else sees only the workspaces where they
   * hold an active membership. Either way an active *tenant* membership is required by the
   * query itself, so revoking one removes this listing immediately.
   */
  @Get()
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.read')
  @ApiOperation({
    summary: 'List workspaces the caller may enter',
    description:
      'Filtered by the caller’s own access: tenant administrators see every workspace in the tenant, other members only their own.',
  })
  @ApiResponse({ status: 200, description: 'The workspaces this caller may enter' })
  @ApiResponse({ status: 403, description: 'MEMBERSHIP_REQUIRED' })
  async list(@CurrentTenantContext() context: TenantContext): Promise<WorkspaceListResponse> {
    return workspaceListResponseSchema.parse(
      await this.workspaces.listWorkspacesForCaller(context),
    );
  }

  @Get(':workspaceId')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.read')
  @ApiOperation({
    summary: 'Read one workspace',
    description:
      'Includes the automation binding, which can only ever be `unassigned` or `not_provisioned` with a null project reference in this phase.',
  })
  @ApiResponse({ status: 200, description: 'The workspace' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such workspace in this tenant' })
  async read(
    @CurrentWorkspaceContext() context: WorkspaceContext,
  ): Promise<WorkspaceDetailResponse> {
    return workspaceDetailResponseSchema.parse(
      await this.workspaces.getWorkspaceForCaller(context),
    );
  }

  /**
   * Updates the workspace profile.
   *
   * There is no `tenantId` in the body schema: a workspace cannot move between tenants, so the
   * field does not exist to be sent, and `.strict()` rejects it if anybody tries.
   */
  @Patch(':workspaceId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.update')
  @ApiOperation({
    summary: 'Update a workspace profile',
    description: 'Name and handle only, and refused while the workspace is archived.',
  })
  @ApiResponse({ status: 200, description: 'The updated workspace' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR — e.g. a `tenantId` field was sent' })
  @ApiResponse({
    status: 409,
    description: 'WORKSPACE_ARCHIVED, CONFLICT or INVALID_STATUS_TRANSITION',
  })
  async update(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Body(new ZodValidationPipe(updateWorkspaceRequestSchema)) body: UpdateWorkspaceRequest,
  ): Promise<WorkspaceDetailResponse> {
    return workspaceDetailResponseSchema.parse(
      await this.workspaces.updateWorkspace(context, body),
    );
  }

  /** Archives the workspace. Reversible; every row and membership stays. */
  @Post(':workspaceId/archive')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.archive')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Archive a workspace',
    description:
      'Keeps the workspace, its memberships and its history; privileged changes are refused until it is restored.',
  })
  @ApiResponse({ status: 200, description: 'The archived workspace' })
  @ApiResponse({ status: 409, description: 'INVALID_STATUS_TRANSITION — already archived' })
  async archive(
    @CurrentWorkspaceContext() context: WorkspaceContext,
  ): Promise<WorkspaceDetailResponse> {
    return workspaceDetailResponseSchema.parse(await this.workspaces.archiveWorkspace(context));
  }

  /** Restores an archived workspace. The one change an archived workspace allows. */
  @Post(':workspaceId/restore')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.restore')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Restore an archived workspace' })
  @ApiResponse({ status: 200, description: 'The restored workspace' })
  @ApiResponse({ status: 409, description: 'INVALID_STATUS_TRANSITION — not archived' })
  async restore(
    @CurrentWorkspaceContext() context: WorkspaceContext,
  ): Promise<WorkspaceDetailResponse> {
    return workspaceDetailResponseSchema.parse(await this.workspaces.restoreWorkspace(context));
  }

  /**
   * The workspace's members.
   *
   * Only people whose tenant membership is active are listed: a row for somebody removed from
   * the tenant would describe access they do not have.
   */
  @Get(':workspaceId/members')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.members.read')
  @ApiOperation({
    summary: 'List workspace members',
    description:
      'Safe fields only. Members whose tenant membership is no longer active are not listed, because their workspace rows no longer grant anything.',
  })
  @ApiResponse({ status: 200, description: 'The members' })
  async members(
    @CurrentWorkspaceContext() context: WorkspaceContext,
  ): Promise<WorkspaceMembersResponse> {
    return workspaceMembersResponseSchema.parse(await this.workspaces.getWorkspaceMembers(context));
  }

  /**
   * Adds an existing tenant member to the workspace.
   *
   * This is not an invitation: invitations are their own flow with their own token, and this
   * route only ever grants access to somebody who already belongs to the tenant.
   */
  @Post(':workspaceId/members')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.members.invite')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Add a tenant member to a workspace',
    description:
      'Tenant membership is the prerequisite, so a target without an active one is refused. A previously removed workspace membership is reactivated rather than duplicated.',
  })
  @ApiResponse({ status: 201, description: 'The workspace member' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR' })
  @ApiResponse({ status: 409, description: 'CONFLICT — already a member, or target not in tenant' })
  async addMember(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Body(new ZodValidationPipe(addWorkspaceMemberRequestSchema))
    body: AddWorkspaceMemberRequest,
  ): Promise<WorkspaceMember> {
    return workspaceMemberSchema.parse(await this.workspaces.addWorkspaceMember(context, body));
  }

  @Patch(':workspaceId/members/:userId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.members.update_role')
  @ApiOperation({ summary: 'Change a workspace member’s role' })
  @ApiResponse({ status: 200, description: 'The updated member' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such workspace membership' })
  @ApiResponse({ status: 409, description: 'WORKSPACE_ARCHIVED' })
  async updateMember(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Param('userId') userId: string,
    @Body(new ZodValidationPipe(updateWorkspaceMemberRequestSchema))
    body: UpdateWorkspaceMemberRequest,
  ): Promise<WorkspaceMember> {
    return workspaceMemberSchema.parse(
      await this.workspaces.updateWorkspaceMemberRole(context, this.requireMemberId(userId), body),
    );
  }

  @Delete(':workspaceId/members/:userId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.members.remove')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Remove a workspace member',
    description:
      'Ends the workspace membership by status. The tenant membership is untouched: leaving a workspace is not leaving the tenant.',
  })
  @ApiResponse({ status: 204, description: 'Workspace membership ended' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such workspace membership' })
  @ApiResponse({ status: 409, description: 'WORKSPACE_ARCHIVED' })
  async removeMember(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Param('userId') userId: string,
  ): Promise<void> {
    await this.workspaces.removeWorkspaceMember(context, this.requireMemberId(userId));
  }

  /**
   * Narrows a route parameter to a member id.
   *
   * A value that is not shaped like an identifier cannot name a membership, so it is reported as
   * absent rather than passed to Postgres, where it would become a driver error.
   */
  private requireMemberId(raw: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(raw)) {
      throw new MemberNotFoundError('member_not_found');
    }
    return raw.toLowerCase();
  }
}
