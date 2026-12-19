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
  acceptInvitationRequestSchema,
  acceptInvitationResponseSchema,
  createTenantInvitationRequestSchema,
  createWorkspaceInvitationRequestSchema,
  invitationListResponseSchema,
  invitationSchema,
  updateTenantInvitationRequestSchema,
  updateWorkspaceInvitationRequestSchema,
  type AcceptInvitationRequest,
  type AcceptInvitationResponse,
  type CreateTenantInvitationRequest,
  type CreateWorkspaceInvitationRequest,
  type Invitation,
  type InvitationListResponse,
  type UpdateTenantInvitationRequest,
  type UpdateWorkspaceInvitationRequest,
} from '@saas/contracts';
import { AuthGuard } from '../auth/auth.guard';
import { CsrfGuard } from '../auth/csrf';
import { CurrentAuth, type AuthContext } from '../auth/request-context';
import { AUTHORIZATION_GUARDS } from '../authorization/authorization.module';
import type { TenantContext, WorkspaceContext } from '../authorization/contexts';
import {
  CurrentTenantContext,
  CurrentWorkspaceContext,
  RequirePermission,
  TenantScoped,
} from '../authorization/decorators';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { InvitationsService, type InvitationTarget } from './invitations.service';

/**
 * The invitation HTTP surface, in three controllers.
 *
 * They are separate because they are protected by *different* authority, and the route is the
 * only place that difference is visible:
 *
 *  - `/tenants/:tenantId/invitations` — the tenant's own membership flow, gated by
 *    `tenant.members.invite` / `tenant.members.read` / `tenant.members.update_role`.
 *  - `/tenants/:tenantId/workspaces/:workspaceId/invitations` — one workspace's membership
 *    flow, gated by the `workspace.members.*` pair, and reachable only for a workspace the
 *    guard resolved from the caller's own access. An invitation to a workspace never confers a
 *    tenant role of the inviter's choosing; see `InvitationsService`.
 *  - `/invitations/accept` — the invitee's own surface. It carries **no permission decorator**,
 *    and that is a deliberate, documented boundary: the invitee is not a member yet, so there is
 *    no permission that could describe them. Authority comes from the token (hashed, single use,
 *    bound to one target) plus a verified session, and the RLS select policy on `invitations`
 *    only shows the row to the account whose verified address matches. `AuthGuard` and
 *    `CsrfGuard` still run, because acceptance is a state change and a cookie-authenticated one.
 *
 * Every mutating route lists the guards in the only order that works — `AuthGuard` first (it
 * attaches the verified session), `CsrfGuard` next (it binds the double-submit token to that
 * session), then the authorization pair — and states its permission explicitly.
 *
 * The path parameters are selectors, not authority: `TenantGuard` re-reads the caller's
 * membership from the database for `:tenantId`, and resolves `:workspaceId` inside that tenant,
 * so a substituted id resolves to nothing.
 */

/** Reads the tenant-scope invitation target out of a guard-verified tenant context. */
function tenantTarget(context: TenantContext): InvitationTarget {
  return {
    actorUserId: context.userId,
    tenantId: context.tenantId,
    workspaceId: null,
    scope: 'tenant',
  };
}

/** Reads the workspace-scope invitation target out of a guard-verified workspace context. */
function workspaceTarget(context: WorkspaceContext): InvitationTarget {
  return {
    actorUserId: context.userId,
    tenantId: context.tenantId,
    workspaceId: context.workspaceId,
    scope: 'workspace',
  };
}

/** Narrows a route parameter to an invitation id, or lets the service report it as absent. */
function requireInvitationId(raw: string): string {
  return raw.trim().toLowerCase();
}

@ApiTags('invitations')
@Controller('tenants/:tenantId/invitations')
export class TenantInvitationsController {
  constructor(@Inject(InvitationsService) private readonly invitations: InvitationsService) {}

  /**
   * Invites an address into the tenant itself (INV-131) — or refuses, for a caller who may not
   * (INV-132).
   *
   * The body cannot name the tenant, the inviter, a status or an expiry; `.strict()` rejects any
   * of those, and the role is one of the two assignable tenant roles, so an invitation can never
   * express ownership transfer.
   */
  @Post()
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.members.invite')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Invite an address into the tenant',
    description:
      'Creates one pending invitation, superseding any earlier pending invitation for the same address, and mails a single-use link. The token is stored only as a SHA-256 hash. A 201 means the mail transport accepted the message; if it did not, the invitation is revoked and the answer is MAIL_UNAVAILABLE rather than a success.',
  })
  @ApiResponse({ status: 201, description: 'The pending invitation' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR — unexpected or invalid field' })
  @ApiResponse({ status: 403, description: 'Access denied — the role may not invite' })
  @ApiResponse({ status: 409, description: 'CONFLICT — that address is already a member' })
  @ApiResponse({ status: 503, description: 'MAIL_UNAVAILABLE — the invitation mail did not leave' })
  async create(
    @CurrentTenantContext() context: TenantContext,
    @Body(new ZodValidationPipe(createTenantInvitationRequestSchema))
    body: CreateTenantInvitationRequest,
  ): Promise<Invitation> {
    return invitationSchema.parse(
      await this.invitations.createInvitation(tenantTarget(context), body),
    );
  }

  /** The tenant's live invitations. Contact details of members are not repeated here. */
  @Get()
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.members.read')
  @ApiOperation({
    summary: 'List the tenant’s pending invitations',
    description:
      'Every pending invitation of the tenant, including workspace-scope ones. No token, hash or link is ever returned: an administrator can revoke or resend, and neither needs the bearer value.',
  })
  @ApiResponse({ status: 200, description: 'The pending invitations' })
  @ApiResponse({ status: 403, description: 'Access denied' })
  async list(@CurrentTenantContext() context: TenantContext): Promise<InvitationListResponse> {
    return invitationListResponseSchema.parse(
      await this.invitations.listInvitations(tenantTarget(context)),
    );
  }

  /** Changes the role a pending invitation offers, reissuing its token (INV-145). */
  @Patch(':invitationId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.members.update_role')
  @ApiOperation({
    summary: 'Change the role a pending invitation offers',
    description:
      'The old grant is revoked and a replacement is issued with a fresh token, so the previous link stops working; both facts are audited. Naming the role the invitation already offers writes nothing.',
  })
  @ApiResponse({ status: 200, description: 'The replacement invitation' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such pending invitation' })
  @ApiResponse({ status: 410, description: 'INVITATION_INVALID — no longer pending' })
  @ApiResponse({ status: 503, description: 'MAIL_UNAVAILABLE' })
  async changeRole(
    @CurrentTenantContext() context: TenantContext,
    @Param('invitationId') invitationId: string,
    @Body(new ZodValidationPipe(updateTenantInvitationRequestSchema))
    body: UpdateTenantInvitationRequest,
  ): Promise<Invitation> {
    return invitationSchema.parse(
      await this.invitations.changeInvitationRole(
        tenantTarget(context),
        requireInvitationId(invitationId),
        body.role,
      ),
    );
  }

  /** Reissues the token and mails a fresh link (INV-143). */
  @Post(':invitationId/resend')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.members.invite')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Resend an invitation',
    description:
      'Rotates the token in place and mails the new link, which supersedes the previous one: the earlier link no longer matches any row. Takes the same authority as creating one.',
  })
  @ApiResponse({ status: 200, description: 'The reissued invitation' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such invitation' })
  @ApiResponse({ status: 410, description: 'INVITATION_INVALID — no longer pending' })
  @ApiResponse({ status: 503, description: 'MAIL_UNAVAILABLE' })
  async resend(
    @CurrentTenantContext() context: TenantContext,
    @Param('invitationId') invitationId: string,
  ): Promise<Invitation> {
    return invitationSchema.parse(
      await this.invitations.resendInvitation(
        tenantTarget(context),
        requireInvitationId(invitationId),
      ),
    );
  }

  /** Revokes a pending invitation: the token stops working at once (INV-144). */
  @Delete(':invitationId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.members.invite')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Revoke a pending invitation',
    description:
      'Ends the invitation by status; the row stays as history. The token it carried cannot be accepted afterwards, immediately. Repeating the request is not an error.',
  })
  @ApiResponse({ status: 204, description: 'Invitation revoked' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such invitation in this tenant' })
  @ApiResponse({ status: 410, description: 'INVITATION_INVALID — already accepted or expired' })
  async revoke(
    @CurrentTenantContext() context: TenantContext,
    @Param('invitationId') invitationId: string,
  ): Promise<void> {
    await this.invitations.revokeInvitation(
      tenantTarget(context),
      requireInvitationId(invitationId),
    );
  }
}

@ApiTags('invitations')
@Controller('tenants/:tenantId/workspaces/:workspaceId/invitations')
export class WorkspaceInvitationsController {
  constructor(@Inject(InvitationsService) private readonly invitations: InvitationsService) {}

  /**
   * Invites an address into one workspace (INV-133).
   *
   * `workspace.members.invite` is satisfied inside *this* workspace only, and the workspace
   * context is resolved by the guard from the caller's own access — so the same role is refused
   * in a workspace where the caller holds nothing. A workspace invitation confers
   * `tenant_member` in the tenant plus the invited workspace role, and nothing else.
   */
  @Post()
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.members.invite')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Invite an address into a workspace',
    description:
      'Creates one pending invitation for this workspace and mails a single-use link. The body cannot name the tenant or the workspace: both come from the path the guard verified. Accepting grants a tenant membership of `tenant_member` and the invited workspace role.',
  })
  @ApiResponse({ status: 201, description: 'The pending invitation' })
  @ApiResponse({ status: 403, description: 'Access denied — not in this workspace' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such workspace in this tenant' })
  @ApiResponse({
    status: 409,
    description: 'CONFLICT — already a member, or the workspace is archived',
  })
  @ApiResponse({ status: 503, description: 'MAIL_UNAVAILABLE' })
  async create(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Body(new ZodValidationPipe(createWorkspaceInvitationRequestSchema))
    body: CreateWorkspaceInvitationRequest,
  ): Promise<Invitation> {
    return invitationSchema.parse(
      await this.invitations.createInvitation(workspaceTarget(context), body),
    );
  }

  /** The workspace's own pending invitations — not the tenant's. */
  @Get()
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.members.read')
  @ApiOperation({
    summary: 'List a workspace’s pending invitations',
    description:
      'Only invitations addressed to this workspace: a workspace administrator has no business enumerating tenant-level invitations.',
  })
  @ApiResponse({ status: 200, description: 'The pending invitations' })
  async list(
    @CurrentWorkspaceContext() context: WorkspaceContext,
  ): Promise<InvitationListResponse> {
    return invitationListResponseSchema.parse(
      await this.invitations.listInvitations(workspaceTarget(context)),
    );
  }

  @Patch(':invitationId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.members.update_role')
  @ApiOperation({ summary: 'Change the role a pending workspace invitation offers' })
  @ApiResponse({ status: 200, description: 'The replacement invitation' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such pending invitation here' })
  @ApiResponse({ status: 410, description: 'INVITATION_INVALID — no longer pending' })
  async changeRole(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Param('invitationId') invitationId: string,
    @Body(new ZodValidationPipe(updateWorkspaceInvitationRequestSchema))
    body: UpdateWorkspaceInvitationRequest,
  ): Promise<Invitation> {
    return invitationSchema.parse(
      await this.invitations.changeInvitationRole(
        workspaceTarget(context),
        requireInvitationId(invitationId),
        body.role,
      ),
    );
  }

  @Post(':invitationId/resend')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.members.invite')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resend a workspace invitation, superseding its token' })
  @ApiResponse({ status: 200, description: 'The reissued invitation' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such invitation here' })
  @ApiResponse({ status: 410, description: 'INVITATION_INVALID — no longer pending' })
  async resend(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Param('invitationId') invitationId: string,
  ): Promise<Invitation> {
    return invitationSchema.parse(
      await this.invitations.resendInvitation(
        workspaceTarget(context),
        requireInvitationId(invitationId),
      ),
    );
  }

  @Delete(':invitationId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('workspace.members.invite')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Revoke a pending workspace invitation' })
  @ApiResponse({ status: 204, description: 'Invitation revoked' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such invitation here' })
  async revoke(
    @CurrentWorkspaceContext() context: WorkspaceContext,
    @Param('invitationId') invitationId: string,
  ): Promise<void> {
    await this.invitations.revokeInvitation(
      workspaceTarget(context),
      requireInvitationId(invitationId),
    );
  }
}

@ApiTags('invitations')
@Controller('invitations')
export class InvitationAcceptanceController {
  constructor(@Inject(InvitationsService) private readonly invitations: InvitationsService) {}

  /**
   * Accepts an invitation as the signed-in invitee.
   *
   * No `@RequirePermission`: see the file comment. The two facts that authorise this are the
   * token (single use, hashed at rest, bound to one tenant/workspace/address/role) and a
   * verified session whose address the invitation names. Nothing in the body can retarget it.
   */
  @Post('accept')
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Accept an invitation',
    description:
      'Turns a pending invitation into an active membership, once. Refused when the invitation is addressed to another verified address (404, indistinguishable from an unknown token), already accepted, revoked or expired (410), or when the tenant or workspace it names is no longer active. `redirectPath` in the answer is always a same-origin path.',
  })
  @ApiResponse({ status: 200, description: 'The membership that was created or reactivated' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR — bad token or return path' })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no invitation for this account' })
  @ApiResponse({ status: 410, description: 'INVITATION_INVALID — no longer acceptable' })
  async accept(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(acceptInvitationRequestSchema)) body: AcceptInvitationRequest,
  ): Promise<AcceptInvitationResponse> {
    return acceptInvitationResponseSchema.parse(
      await this.invitations.acceptInvitation({
        userId: auth.userId,
        token: body.token,
        returnPath: body.returnPath,
      }),
    );
  }
}
