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
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import {
  createTenantRequestSchema,
  memberPageQuerySchema,
  tenantListResponseSchema,
  tenantMembersResponseSchema,
  tenantMemberSchema,
  tenantSummarySchema,
  transferTenantOwnershipRequestSchema,
  updateTenantMemberRequestSchema,
  updateTenantRequestSchema,
  type CreateTenantRequest,
  type MemberPageQuery,
  type TenantListResponse,
  type TenantMember,
  type TenantMembersResponse,
  type TenantSummary,
  type TransferTenantOwnershipRequest,
  type UpdateTenantMemberRequest,
  type UpdateTenantRequest,
} from '@saas/contracts';
import { AuthGuard } from '../auth/auth.guard';
import { AuthService, type StepUpInput } from '../auth/auth.service';
import { CsrfGuard } from '../auth/csrf';
import { CurrentAuth, readClientIp, type AuthContext } from '../auth/request-context';
import { AUTHORIZATION_GUARDS } from '../authorization/authorization.module';
import { MembershipRequiredError } from '../authorization/authorization.errors';
import type { TenantContext } from '../authorization/contexts';
import { CurrentTenantContext, RequirePermission, TenantScoped } from '../authorization/decorators';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { TenantService } from './tenant.service';
import { MemberNotFoundError } from './tenancy.errors';

/**
 * The tenant HTTP surface: lifecycle, profile, suspension and member management.
 *
 * Three rules shape every handler here, copied deliberately from `auth.controller.ts` so the
 * two surfaces cannot drift in behaviour:
 *
 *  1. **Bodies are validated by the shared contracts with a strict allowlist.** Every request
 *     schema is `.strict()`, so a body carrying `status`, `ownerId`, `tenantId` or `role` where
 *     this API does not accept it is *rejected*, not ignored. That is what makes mass
 *     assignment a 400 rather than an escalation path.
 *  2. **Guards, in the only order that works.** `AuthGuard` runs first (it attaches the
 *     verified session), `CsrfGuard` next on state-changing routes (it binds the double-submit
 *     token to the session), then the authorization pair resolves the tenant context and
 *     decides the permission. Reversing either pair is a broken deployment, not a subtle bug:
 *     `CsrfGuard` would find no session hash, and `TenantGuard` would find no caller.
 *  3. **The path parameter is a selector, not authority.** `:tenantId` names which of the
 *     caller's memberships this request is about; `TenantGuard` re-reads that membership from
 *     the database and refuses anything else with `MEMBERSHIP_REQUIRED`. A substituted id
 *     therefore resolves to nothing rather than to another tenant's data.
 *
 * The one route without an authorization guard is `POST :tenantId/reactivate`, and the reason
 * is in `TenantService.reactivateTenant`: a suspended tenant cannot produce a tenant context,
 * so the recovery authority is verified from the membership row inside the service.
 */
@ApiTags('tenants')
@Controller('tenants')
export class TenancyController {
  constructor(
    @Inject(TenantService) private readonly tenants: TenantService,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  /**
   * Creates a tenant and the caller's owner membership in it, plus a default workspace.
   *
   * Not tenant-scoped: the caller has no tenant yet, which is exactly the onboarding case.
   * `tenants_insert` (0004) permits the insert for any authenticated user for the same reason.
   */
  @Post()
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Create a tenant',
    description:
      'One transaction: the tenant, the creator as its owner, and a default workspace. A failure anywhere leaves nothing behind, so an unfinished onboarding cannot exist. The URL handle is derived from the name and disambiguated server-side, so the answer never reveals whether another tenant already uses it.',
  })
  @ApiResponse({ status: 201, description: 'Tenant created, caller is its owner' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR — unexpected or invalid field' })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  @ApiResponse({ status: 503, description: 'DEPENDENCY_UNAVAILABLE — the write did not land' })
  async create(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(createTenantRequestSchema)) body: CreateTenantRequest,
  ): Promise<TenantSummary> {
    return tenantSummarySchema.parse(
      await this.tenants.createTenant({ userId: auth.userId, name: body.name }),
    );
  }

  /** The caller's own enterable memberships. No tenant context: it lists them. */
  @Get()
  @UseGuards(AuthGuard)
  @ApiOperation({
    summary: 'List the tenants this account may enter',
    description:
      'Only the caller’s own active memberships, with the tenant’s name, handle and status. There is no default tenant and no enumeration of the platform’s tenants.',
  })
  @ApiResponse({ status: 200, description: 'The caller’s memberships' })
  @ApiResponse({ status: 401, description: 'UNAUTHENTICATED' })
  async list(@CurrentAuth() auth: AuthContext): Promise<TenantListResponse> {
    return tenantListResponseSchema.parse(await this.tenants.listTenantsForUser(auth.userId));
  }

  @Get(':tenantId')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.read')
  @ApiOperation({ summary: 'Read one tenant' })
  @ApiResponse({ status: 200, description: 'The tenant' })
  @ApiResponse({ status: 403, description: 'MEMBERSHIP_REQUIRED — no membership in that tenant' })
  async read(@CurrentTenantContext() context: TenantContext): Promise<TenantSummary> {
    return tenantSummarySchema.parse(await this.tenants.getTenantForCaller(context));
  }

  /**
   * Updates the profile. Name and slug only: `status` is not in the contract, and the service
   * has no statement that could write it.
   */
  @Patch(':tenantId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.update')
  @ApiOperation({
    summary: 'Update a tenant profile',
    description:
      'Name and URL handle only. Status is not editable here: suspension and closure are their own audited operations.',
  })
  @ApiResponse({ status: 200, description: 'The updated tenant' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR — e.g. a `status` field was sent' })
  @ApiResponse({ status: 409, description: 'CONFLICT — that URL handle is already in use' })
  async update(
    @CurrentTenantContext() context: TenantContext,
    @Body(new ZodValidationPipe(updateTenantRequestSchema)) body: UpdateTenantRequest,
  ): Promise<TenantSummary> {
    return tenantSummarySchema.parse(await this.tenants.updateTenant(context, body));
  }

  /**
   * Suspends the tenant.
   *
   * Takes `tenant.update`: reversible suspension is the same authority as editing the profile,
   * unlike `tenant.close`, which is owner-only and terminal.
   */
  @Post(':tenantId/suspend')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.update')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Suspend a tenant',
    description:
      'Every context for the tenant stops resolving immediately — for every member, on their next request. Reversible, and audited.',
  })
  @ApiResponse({ status: 200, description: 'The suspended tenant' })
  @ApiResponse({ status: 409, description: 'INVALID_STATUS_TRANSITION — already suspended' })
  async suspend(@CurrentTenantContext() context: TenantContext): Promise<TenantSummary> {
    return tenantSummarySchema.parse(await this.tenants.suspendTenant(context));
  }

  /**
   * Reactivates a suspended tenant.
   *
   * Deliberately *not* guarded by `TenantGuard`: a suspended tenant produces no tenant context
   * (`tenant_not_active`), so the recovery authority — an active owner membership, read from
   * the database in this request — is verified inside the service. See that method for why the
   * asymmetry (an administrator may suspend, only an owner may reactivate) is intended.
   */
  @Post(':tenantId/reactivate')
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reactivate a suspended tenant',
    description:
      'Owner only. A suspended tenant cannot resolve a tenant context, so this is the one route whose authority is established from the membership row rather than from a permission decorator.',
  })
  @ApiResponse({ status: 200, description: 'The reactivated tenant' })
  @ApiResponse({ status: 403, description: 'MEMBERSHIP_REQUIRED — no membership, or not an owner' })
  @ApiResponse({ status: 409, description: 'INVALID_STATUS_TRANSITION — not suspended' })
  async reactivate(
    @CurrentAuth() auth: AuthContext,
    @Param('tenantId') tenantId: string,
  ): Promise<TenantSummary> {
    return tenantSummarySchema.parse(
      await this.tenants.reactivateTenant({
        userId: auth.userId,
        tenantId: this.requireTenantId(tenantId),
      }),
    );
  }

  /**
   * The member list.
   *
   * Requires `tenant.read` rather than `tenant.members.read`, so a plain member can see who
   * else is in the tenant; contact details are the field gated by the stronger permission, and
   * the service returns `email: null` without them.
   */
  @Get(':tenantId/members')
  @UseGuards(AuthGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.read')
  @ApiOperation({
    summary: 'List tenant members',
    description:
      'Paginated. Safe fields only: no session material, no hashes, no tokens. Contact details are withheld (`email: null`) unless the caller holds tenant.members.read.',
  })
  @ApiResponse({ status: 200, description: 'A page of members' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR — bad pagination' })
  @ApiResponse({ status: 403, description: 'MEMBERSHIP_REQUIRED' })
  async members(
    @CurrentTenantContext() context: TenantContext,
    @Query(new ZodValidationPipe(memberPageQuerySchema, 'query')) page: MemberPageQuery,
  ): Promise<TenantMembersResponse> {
    return tenantMembersResponseSchema.parse(await this.tenants.getTenantMembers(context, page));
  }

  /** Changes a member's tenant role. The final owner cannot be demoted (409). */
  @Patch(':tenantId/members/:userId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.members.update_role')
  @ApiOperation({
    summary: 'Change a tenant member’s role',
    description:
      'tenant_admin and tenant_member only: making somebody an owner is ownership transfer, which is a separate audited flow. Demoting the final owner is refused.',
  })
  @ApiResponse({ status: 200, description: 'The updated member' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR — e.g. role `tenant_owner`' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such membership' })
  @ApiResponse({ status: 409, description: 'LAST_OWNER_REQUIRED' })
  async updateMember(
    @CurrentTenantContext() context: TenantContext,
    @Param('userId') userId: string,
    @Body(new ZodValidationPipe(updateTenantMemberRequestSchema))
    body: UpdateTenantMemberRequest,
  ): Promise<TenantMember> {
    return tenantMemberSchema.parse(
      await this.tenants.updateMemberRole(context, this.requireMemberId(userId), body),
    );
  }

  /**
   * Hands the tenant to another member.
   *
   * Owner-only — `tenant.ownership.transfer` is granted to `tenant_owner` and nobody else — and
   * step-up protected, so a stolen session on its own cannot move a customer's tenant to an
   * attacker's account. The recipient is named by id and nothing else: the role granted, the
   * role the caller keeps, and the tenant all come from the service and the verified context,
   * so no request field can choose them.
   */
  @Post(':tenantId/ownership/transfer')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.ownership.transfer')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Transfer tenant ownership',
    description:
      'Requires a step-up proof (the current password, or a valid authenticator code) and tenant.ownership.transfer, which only the owner holds. The recipient must be an active, email-verified member; the previous owner keeps a tenant_admin membership, so the tenant is never left without an owner.',
  })
  @ApiResponse({ status: 200, description: 'The promoted member' })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR — malformed body' })
  @ApiResponse({ status: 403, description: 'MEMBERSHIP_REQUIRED, FORBIDDEN, or STEP_UP_REQUIRED' })
  @ApiResponse({
    status: 409,
    description: 'CONFLICT — transfer to self, recipient not active, or recipient already owner',
  })
  async transferOwnership(
    @CurrentAuth() auth: AuthContext,
    @CurrentTenantContext() context: TenantContext,
    @Body(new ZodValidationPipe(transferTenantOwnershipRequestSchema))
    body: TransferTenantOwnershipRequest,
    @Req() request: Request,
  ): Promise<TenantMember> {
    // Built conditionally so an absent proof is an absent field, not an explicit `undefined`.
    const proof: StepUpInput = {
      ...(body.password === undefined ? {} : { password: body.password }),
      ...(body.code === undefined ? {} : { code: body.code }),
    };
    await this.auth.assertStepUpProof(
      auth,
      proof,
      'tenant-ownership-transfer',
      'tenant.ownership.transfer',
      readClientIp(request),
    );
    return tenantMemberSchema.parse(
      await this.tenants.transferOwnership(context, this.requireMemberId(body.userId)),
    );
  }

  /** Ends a membership by status. Refused when it would leave no active owner. */
  @Delete(':tenantId/members/:userId')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.members.remove')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Remove a tenant member',
    description:
      'Sets the membership to `removed`; the row and its history stay. Refused for the final active owner.',
  })
  @ApiResponse({ status: 204, description: 'Membership ended' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such membership' })
  @ApiResponse({ status: 409, description: 'LAST_OWNER_REQUIRED' })
  async removeMember(
    @CurrentTenantContext() context: TenantContext,
    @Param('userId') userId: string,
  ): Promise<void> {
    await this.tenants.removeMember(context, this.requireMemberId(userId));
  }

  /** Suspends a membership: access stops now, history stays. */
  @Post(':tenantId/members/:userId/suspend')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.members.remove')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Suspend a tenant member',
    description:
      'A suspension is a revocation that keeps the row. Workspace access inside the tenant stops on that person’s next request. Refused for the final active owner.',
  })
  @ApiResponse({ status: 204, description: 'Membership suspended' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such membership' })
  @ApiResponse({ status: 409, description: 'LAST_OWNER_REQUIRED or INVALID_STATUS_TRANSITION' })
  async suspendMember(
    @CurrentTenantContext() context: TenantContext,
    @Param('userId') userId: string,
  ): Promise<void> {
    await this.tenants.suspendMember(context, this.requireMemberId(userId));
  }

  /** Reinstates a suspended membership. `removed` is terminal here (invitations own the way back). */
  @Post(':tenantId/members/:userId/reactivate')
  @UseGuards(AuthGuard, CsrfGuard, ...AUTHORIZATION_GUARDS)
  @TenantScoped()
  @RequirePermission('tenant.members.remove')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Reactivate a tenant member',
    description:
      'Undoes a suspension. A `removed` membership cannot be revived here: re-invitation is the documented path back and belongs to the invitations flow.',
  })
  @ApiResponse({ status: 204, description: 'Membership reactivated' })
  @ApiResponse({ status: 404, description: 'NOT_FOUND — no such membership' })
  @ApiResponse({ status: 409, description: 'INVALID_STATUS_TRANSITION' })
  async reactivateMember(
    @CurrentTenantContext() context: TenantContext,
    @Param('userId') userId: string,
  ): Promise<void> {
    await this.tenants.reactivateMember(context, this.requireMemberId(userId));
  }

  /**
   * Narrows a route parameter to a member id.
   *
   * A value that is not shaped like an identifier cannot name a membership, so it is reported
   * as absent — the same answer a real id belonging to nobody gets. Passing it to Postgres
   * would turn a client mistake into a driver error.
   */
  private requireMemberId(raw: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(raw)) {
      throw new MemberNotFoundError('member_not_found');
    }
    return raw.toLowerCase();
  }

  /** The same narrowing for the tenant id, on the one route the guard does not read it. */
  private requireTenantId(raw: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(raw)) {
      throw new MembershipRequiredError('invalid_tenant_id');
    }
    return raw.toLowerCase();
  }
}
