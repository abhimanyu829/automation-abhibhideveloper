import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import {
  INVITATION_ROLE_IDS,
  INVITATION_SCOPES,
  INVITATION_STATUSES,
  isSafeReturnPath,
  type AcceptInvitationResponse,
  type Invitation,
  type InvitationListResponse,
  type InvitationRoleId,
  type InvitationScope,
  type InvitationStatus,
} from '@saas/contracts';
import { AuditService } from '../audit/audit.service';
import { mailUnavailable, rateLimited } from '../auth/auth-errors';
import { RateLimitService } from '../auth/rate-limit.service';
import { normaliseEmail } from '../auth/secret';
import { ValidationFailedError } from '../common/errors/validation-failed.error';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { getRequestId } from '../common/logging/request-context';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { DatabaseService } from '../database/database.service';
import { SCOPE_SETTING_KEYS, type Transaction } from '../database/transaction';
import { MailService } from '../mail/mail.service';
import { assertRowWritten, runScoped } from '../tenancy/scoped-transaction';
import { TenancyUnavailableError, WorkspaceArchivedError } from '../tenancy/tenancy.errors';
import {
  INVITATION_TTL_MINUTES,
  invitationAcceptLink,
  invitationTokenHash,
  isInvitationTokenShaped,
  issueInvitationToken,
  type IssuedInvitationToken,
} from './invitation-token';
import {
  InvitationNotFoundError,
  InvitationTargetExistsError,
  InvitationUnavailableError,
  InvitationUnusableError,
  type InvitationMissingReason,
  type InvitationUnusableReason,
} from './invitations.errors';

/**
 * Invitations: the only flow that puts a second person into a tenant.
 *
 * ## The three properties that make this safe
 *
 *  1. **The token is a bearer grant with a hashed record.** `invitations.token_hash` holds the
 *     SHA-256 of a 32-byte random value and nothing else (INV-135); the plaintext exists for
 *     one request, in one mail body. A token is looked up by hashing it, so it cannot be
 *     enumerated, guessed from a prefix, or replayed from a database dump.
 *
 *  2. **The token is bound to one target and one address.** A row carries the tenant, the
 *     optional workspace, the normalised invitee address and the role. The acceptance route
 *     takes *only* a token (INV-142): no body field can retarget the grant, and the RLS select
 *     policy on `invitations` shows a row to an invitee only when their verified address
 *     matches — which is also what blocks acceptance before verification (INV-141) and by a
 *     different address (INV-137).
 *
 *  3. **Acceptance is serialised by a row lock.** `select … for update` on the invitation row
 *     is the concurrency gate (INV-146): two simultaneous acceptances both reach the lock, one
 *     wins, and the second re-reads the row *after* the first committed, sees `accepted`, and
 *     refuses. The unique index on `tenant_memberships (tenant_id, user_id)` is the second
 *     line — even if that lock were lost, a duplicate membership cannot exist.
 *
 * ## Why some refusals are values and not exceptions
 *
 * A few refusals are also state changes: an expired invitation is *marked* expired as it is
 * refused (INV-150 asks for an audit event for that), and a resend supersedes the previous
 * token (INV-143). Throwing from inside `runScoped` would roll those writes back, so the
 * acceptance transaction returns a `refused` value, the caller throws after it commits, and
 * the denial is recorded in its own transaction. Nothing is swallowed: a refusal returned
 * rather than thrown is still a refusal, and it is still audited.
 *
 * ## Pending is never active
 *
 * An invitation row grants nothing. Membership exists only once a `tenant_memberships` (and,
 * for a workspace invitation, a `workspace_memberships`) row says `active`, and every guard in
 * this API reads memberships, never invitations. Creating an invitation therefore cannot widen
 * anybody's access, which is why the flows below can afford to supersede and revoke freely.
 */
@Injectable()
export class InvitationsService {
  private readonly logger: Logger;

  constructor(
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(MailService) private readonly mail: MailService,
    // The invitation budget lives beside the credential budgets because both are abuse
    // controls on the same infrastructure (ADR-006 on explicit class-typed tokens).
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
    // Explicit token for a class-typed dependency: the test transform does not emit
    // `design:paramtypes`, so a bare class type would arrive `undefined` (ADR-006).
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {
    this.logger = rootLogger.child({ component: 'invitations' });
  }

  /** Bounded so one list call cannot scan an unbounded number of rows. */
  private static readonly LIST_LIMIT = 200;

  /** How many stale invitations one sweep may retire, so a sweep is never unbounded work. */
  private static readonly SWEEP_LIMIT = 50;

  // ── Administrator surface ──────────────────────────────────────────────────────

  /**
   * Creates a pending invitation and mails it.
   *
   * Everything the row needs is decided here, not by the caller: the id and the token are
   * generated client-side (`insert … returning` would have to satisfy the SELECT policy for the
   * new row), the scope comes from the route the guard verified, and the lifetime is a server
   * constant.
   *
   * A previously pending invitation for the same address and the same target is superseded in
   * the same transaction: two live tokens for one address are two ways into the tenant, and the
   * older one was mailed to a mailbox that may no longer be the right one.
   */
  async createInvitation(
    target: InvitationTarget,
    input: { readonly email: string; readonly role: InvitationRoleId },
  ): Promise<Invitation> {
    await this.enforceInvitationBudget(target);
    const role = this.roleForScope(target.scope, input.role);
    const email = normaliseEmail(input.email);
    const issued = issueInvitationToken();

    const created = await runScoped(this.database, this.scopeOf(target), async (tx) => {
      const names = await this.readTargetNames(tx, target);
      await this.assertTargetNotMember(tx, target, email);
      await this.supersedePending(tx, target, email);

      const invitation = await this.insertInvitation(tx, target, { email, role, issued });
      await this.audit.record(tx, {
        action: 'invitation.created',
        outcome: 'success',
        actorId: target.actorUserId,
        tenantId: target.tenantId,
        workspaceId: target.workspaceId,
        targetType: 'invitation',
        targetId: invitation.id,
        requestId: getRequestId() ?? null,
        metadata: { scope: target.scope, roleId: role, expiresAt: invitation.expiresAt },
      });
      return { invitation, names };
    });

    await this.deliver(target, created, issued);
    return created.invitation;
  }

  /**
   * Refuses to send more invitation mail than one administrator's budget allows (SEC-212).
   *
   * Checked before any row is written, so a refused attempt leaves no invitation, no
   * superseded token and no audit trail claiming a grant existed. The refusal fails closed:
   * when the rate-limit store cannot answer, `consume` reports `store_unavailable` and the
   * attempt is refused rather than waved through, because an unbounded mail relay is exactly
   * what an unavailable limiter would otherwise permit.
   */
  private async enforceInvitationBudget(target: InvitationTarget): Promise<void> {
    const decision = await this.rateLimits.consume(
      this.rateLimits.invitationBucket(target.tenantId, target.actorUserId),
    );
    if (decision.allowed) {
      return;
    }
    this.logger.warn(
      {
        tenantId: target.tenantId,
        actorId: target.actorUserId,
        basis: decision.basis === 'store_unavailable' ? 'rate_limit_unavailable' : 'rate_limited',
        retryAfterSeconds: decision.retryAfterSeconds,
      },
      'invitation refused by rate limit',
    );
    throw rateLimited(decision.retryAfterSeconds);
  }

  /**
   * The live invitations of one target.
   *
   * Pending only: showing an accepted or revoked row beside a live one invites the reader to
   * act on something that is already history. The tenant surface lists every invitation of the
   * tenant, the workspace surface only those addressed to that workspace — a workspace
   * administrator has no business enumerating tenant-level invitations.
   */
  async listInvitations(target: InvitationTarget): Promise<InvitationListResponse> {
    return runScoped(this.database, this.scopeOf(target), async (tx) => {
      await this.retireExpired(tx, target);
      const rows = (
        await tx.query<InvitationRow>(
          `select ${INVITATION_COLUMNS}
           from invitations
           where tenant_id = $1
             and ($2::uuid is null or workspace_id = $2)
             and status = 'pending'
           order by created_at desc, id asc
           limit $3`,
          [target.tenantId, target.workspaceId, InvitationsService.LIST_LIMIT],
        )
      ).rows;
      return { invitations: rows.map((row) => this.toInvitation(row)) };
    });
  }

  /**
   * Revokes a pending invitation: the token stops working immediately (INV-144).
   *
   * Idempotent for an already-revoked row — asking twice is not an error — but an accepted or
   * expired invitation cannot be revoked, because that would claim to have undone something
   * that already happened.
   */
  async revokeInvitation(target: InvitationTarget, invitationId: string): Promise<void> {
    await runScoped(this.database, this.scopeOf(target), async (tx) => {
      const row = await this.lockInvitation(tx, target, invitationId);
      if (row.status === 'revoked') {
        return;
      }
      this.assertPendingStatus(row);

      const updated = await tx.query(
        `update invitations set status = 'revoked', revoked_at = now()
         where id = $1 and status = 'pending'`,
        [row.id],
      );
      this.assertInvitationWritten(updated.rowCount);
      await this.audit.record(tx, {
        action: 'invitation.revoked',
        outcome: 'success',
        actorId: target.actorUserId,
        tenantId: target.tenantId,
        workspaceId: row.workspace_id,
        targetType: 'invitation',
        targetId: row.id,
        requestId: getRequestId() ?? null,
      });
    });
  }

  /**
   * Reissues an invitation's token and lifetime, and mails the new link (INV-143).
   *
   * The rotation *is* the supersession: `token_hash` is rewritten in place, so the link in the
   * earlier mail stops matching any row the moment this commits. Nothing is replayed and no
   * second row is created, which keeps "one live invitation per address per target" true even
   * after several resends.
   */
  async resendInvitation(target: InvitationTarget, invitationId: string): Promise<Invitation> {
    const issued = issueInvitationToken();

    const created = await runScoped(
      this.database,
      this.scopeOf(target),
      async (tx): Promise<CreatedInvitation | { readonly refusal: InvitationUnusableReason }> => {
        const row = await this.lockInvitation(tx, target, invitationId);
        this.assertPendingStatus(row);
        if (row.expires_at.getTime() <= Date.now()) {
          await this.markExpired(tx, {
            id: row.id,
            tenantId: row.tenant_id,
            workspaceId: row.workspace_id,
          });
          return { refusal: 'invitation_expired' };
        }
        const names = await this.readTargetNames(tx, target);

        const updated = await tx.query(
          `update invitations set token_hash = $2, expires_at = $3
           where id = $1 and status = 'pending'`,
          [row.id, issued.hash, issued.expiresAt],
        );
        this.assertInvitationWritten(updated.rowCount);
        await this.audit.record(tx, {
          action: 'invitation.resent',
          outcome: 'success',
          actorId: target.actorUserId,
          tenantId: target.tenantId,
          workspaceId: row.workspace_id,
          targetType: 'invitation',
          targetId: row.id,
          requestId: getRequestId() ?? null,
          metadata: { expiresAt: issued.expiresAt.toISOString() },
        });

        const reissued = await this.selectInvitation(tx, row.id);
        if (reissued === null) {
          throw new InvitationUnavailableError('invitation_write_refused');
        }
        return { invitation: reissued, names };
      },
    );

    if ('refusal' in created) {
      throw new InvitationUnusableError(created.refusal);
    }
    await this.deliver(target, created, issued);
    return created.invitation;
  }

  /**
   * Changes the role a pending invitation offers (INV-145).
   *
   * The grant an invitation represents is `(address, target, role)`, so changing the role
   * cannot leave the old grant alive: the pending row is revoked and a replacement is issued
   * with a fresh token, and both facts are audited. Mutating `role_id` on the live row instead
   * would leave the recipient holding a token whose mail states one role and whose row states
   * another.
   *
   * A request naming the role the invitation already offers writes nothing and mails nothing.
   */
  async changeInvitationRole(
    target: InvitationTarget,
    invitationId: string,
    roleInput: InvitationRoleId,
  ): Promise<Invitation> {
    const role = this.roleForScope(target.scope, roleInput);
    const issued = issueInvitationToken();

    const created = await runScoped(
      this.database,
      this.scopeOf(target),
      async (tx): Promise<CreatedInvitation | { readonly unchanged: Invitation }> => {
        const row = await this.lockInvitation(tx, target, invitationId);
        this.assertPendingStatus(row);
        if (row.role_id === role) {
          return { unchanged: this.toInvitation(row) };
        }
        const names = await this.readTargetNames(tx, target);

        const revoked = await tx.query(
          `update invitations set status = 'revoked', revoked_at = now()
           where id = $1 and status = 'pending'`,
          [row.id],
        );
        this.assertInvitationWritten(revoked.rowCount);
        await this.audit.record(tx, {
          action: 'invitation.role_changed',
          outcome: 'success',
          actorId: target.actorUserId,
          tenantId: target.tenantId,
          workspaceId: row.workspace_id,
          targetType: 'invitation',
          targetId: row.id,
          requestId: getRequestId() ?? null,
          metadata: { from: row.role_id, to: role },
        });

        const replacement = await this.insertInvitation(tx, target, {
          email: row.email_normalized,
          role,
          issued,
        });
        await this.audit.record(tx, {
          action: 'invitation.created',
          outcome: 'success',
          actorId: target.actorUserId,
          tenantId: target.tenantId,
          workspaceId: target.workspaceId,
          targetType: 'invitation',
          targetId: replacement.id,
          requestId: getRequestId() ?? null,
          metadata: {
            scope: target.scope,
            roleId: role,
            replaces: row.id,
            expiresAt: replacement.expiresAt,
          },
        });
        return { invitation: replacement, names };
      },
    );

    if ('unchanged' in created) {
      return created.unchanged;
    }
    await this.deliver(target, created, issued);
    return created.invitation;
  }

  // ── Acceptance ────────────────────────────────────────────────────────────────

  /**
   * Accepts an invitation for the signed-in, verified invitee.
   *
   * One transaction, in the only order RLS allows:
   *
   *  1. read the invitation by the *hash* of the presented token, with no tenant context — the
   *     select policy shows it only because this account's verified address matches;
   *  2. adopt the invitation's tenant for the rest of the transaction, and verify the setting
   *     landed before anything is written;
   *  3. lock the row (`for update`) — the concurrency gate — and take every decision after it
   *     from the locked row rather than from the earlier read;
   *  4. grant membership, mark the invitation accepted, and audit, all in the same commit.
   *
   * Refusals are returned rather than thrown, because the expired case also writes.
   */
  async acceptInvitation(input: {
    readonly userId: string;
    readonly token: string;
    readonly returnPath?: string | undefined;
  }): Promise<AcceptInvitationResponse> {
    if (!isInvitationTokenShaped(input.token)) {
      await this.recordAcceptDenied({
        reason: 'invitation_not_found',
        actorId: input.userId,
        tenantId: null,
        workspaceId: null,
        invitationId: null,
      });
      throw new InvitationNotFoundError();
    }
    const presentedHash = invitationTokenHash(input.token);

    const outcome = await runScoped(
      this.database,
      { userId: input.userId, tenantId: null },
      async (tx): Promise<AcceptOutcome> => {
        const found = (
          await tx.query<InvitationRow>(
            `select ${INVITATION_COLUMNS} from invitations where token_hash = $1`,
            [presentedHash],
          )
        ).rows[0];
        if (found === undefined) {
          return { kind: 'refused', reason: 'invitation_not_found', row: null };
        }

        await this.adoptTenant(tx, found.tenant_id);

        const row = (
          await tx.query<InvitationRow>(
            `select ${INVITATION_COLUMNS} from invitations where id = $1 for update`,
            [found.id],
          )
        ).rows[0];
        if (row === undefined) {
          return { kind: 'refused', reason: 'invitation_not_found', row: null };
        }

        // Fails closed on a row outside the catalogue, so no decision below reads a value this
        // build cannot interpret.
        const invitation = this.toInvitation(row);

        // The address check is the second gate behind the policy (INV-137): a row this caller
        // may see must still be addressed to them, and a mismatch answers as "not found", so
        // holding somebody else's token teaches nothing.
        const account = await this.readAccount(tx, input.userId);
        if (account === null || account.email_normalized !== invitation.email) {
          return { kind: 'refused', reason: 'invitation_not_found', row };
        }

        if (invitation.status !== 'pending') {
          return { kind: 'refused', reason: refusalForStatus(invitation.status), row };
        }
        if (row.expires_at.getTime() <= Date.now()) {
          await this.markExpired(tx, {
            id: row.id,
            tenantId: row.tenant_id,
            workspaceId: row.workspace_id,
          });
          return { kind: 'refused', reason: 'invitation_expired', row };
        }

        if (invitation.scope === 'workspace' && invitation.workspaceId === null) {
          // Cannot happen under `invitations_scope_shape`; a row that contradicts the schema is
          // not one this build may act on.
          throw new InvitationUnavailableError('unreadable_state');
        }
        if (invitation.scope === 'tenant' && !TENANT_INVITABLE_ROLES.includes(invitation.role)) {
          // An invitation may not confer ownership, so a row naming an owner refuses here rather
          // than granting the tenant (ADR-012 §4: transfer is its own audited flow).
          throw new InvitationUnavailableError('unreadable_state');
        }

        const acceptTarget = await this.readAcceptTarget(tx, {
          tenantId: row.tenant_id,
          workspaceId: row.workspace_id,
        });
        if (acceptTarget === null) {
          return { kind: 'refused', reason: 'target_not_active', row };
        }

        const tenantRole =
          invitation.scope === 'tenant' ? invitation.role : TENANT_ROLE_FOR_WORKSPACE_GUESTS;
        const tenantGrant = await this.grantTenantMembership(tx, {
          tenantId: row.tenant_id,
          userId: input.userId,
          role: tenantRole,
        });

        let workspaceGrant: MembershipGrant | null = null;
        if (invitation.scope === 'workspace' && invitation.workspaceId !== null) {
          workspaceGrant = await this.grantWorkspaceMembership(tx, {
            tenantId: row.tenant_id,
            workspaceId: invitation.workspaceId,
            userId: input.userId,
            role: invitation.role,
          });
        }

        const consumed = await tx.query(
          `update invitations set status = 'accepted', consumed_at = now()
           where id = $1 and status = 'pending'`,
          [row.id],
        );
        this.assertInvitationWritten(consumed.rowCount);

        await this.audit.record(tx, {
          action: 'invitation.accepted',
          outcome: 'success',
          actorId: input.userId,
          tenantId: row.tenant_id,
          workspaceId: row.workspace_id,
          targetType: 'invitation',
          targetId: row.id,
          requestId: getRequestId() ?? null,
          metadata: {
            scope: invitation.scope,
            roleId: invitation.role,
            tenantMembershipCreated: tenantGrant.created,
            tenantMembershipChanged: tenantGrant.changed,
            workspaceMembershipCreated: workspaceGrant?.created ?? false,
            workspaceMembershipChanged: workspaceGrant?.changed ?? false,
          },
        });

        return {
          kind: 'accepted',
          tenantId: row.tenant_id,
          tenantName: acceptTarget.tenantName,
          workspaceId: invitation.scope === 'workspace' ? invitation.workspaceId : null,
          role: workspaceGrant?.role ?? tenantGrant.role,
          returnPath: input.returnPath,
        };
      },
    );

    if (outcome.kind === 'refused') {
      await this.recordAcceptDenied({
        reason: outcome.reason,
        actorId: input.userId,
        tenantId: outcome.row?.tenant_id ?? null,
        workspaceId: outcome.row?.workspace_id ?? null,
        invitationId: outcome.row?.id ?? null,
      });
      if (outcome.reason === 'invitation_not_found') {
        throw new InvitationNotFoundError();
      }
      throw new InvitationUnusableError(outcome.reason);
    }

    return {
      tenantId: outcome.tenantId,
      tenantName: outcome.tenantName,
      workspaceId: outcome.workspaceId,
      role: this.narrowRole(outcome.role),
      membershipStatus: 'active',
      redirectPath: this.redirectPath(outcome.tenantId, outcome.returnPath),
    };
  }

  // ── Delivery ─────────────────────────────────────────────────────────────────

  /**
   * Mails an invitation link, and undoes the invitation when the mail cannot be sent.
   *
   * The invitation is written before the mail is attempted (the row has to exist for the token
   * to mean anything), so a failed send must not leave a *live* pending invitation behind: it
   * would be an invitation nobody received that still occupies the address. The row is
   * therefore revoked, the failure audited, and the request answers `MAIL_UNAVAILABLE` — never a
   * success (INV-149). `AuthService` follows the same rule for verification mail; what differs
   * is that an invitation has a revocable row, so "pending" can be cleared rather than merely
   * abandoned.
   */
  private async deliver(
    target: InvitationTarget,
    created: CreatedInvitation,
    issued: IssuedInvitationToken,
  ): Promise<void> {
    const outcome = await this.mail.sendInvitationEmail({
      to: created.invitation.email,
      invitedByName: created.names.invitedByName,
      organisationName: created.names.organisationName,
      roleLabel: roleLabel(created.invitation.role, created.names.workspaceName),
      link: invitationAcceptLink(this.config.auth.emailLinkBaseUrl, issued.secret),
      expiresInMinutes: INVITATION_TTL_MINUTES,
    });

    if (outcome.status === 'delivered') {
      return;
    }

    const reason =
      outcome.status === 'unavailable' ? `mail_${outcome.reason}` : `mail_failed_${outcome.reason}`;
    this.logger.warn(
      { invitationId: created.invitation.id, outcome: outcome.status },
      'invitation mail was not delivered; revoking the pending invitation',
    );
    await this.discardInvitation(target, created.invitation.id, reason);
    throw mailUnavailable();
  }

  /**
   * Revokes an invitation whose mail never left, in its own transaction.
   *
   * Best effort by design: the caller is already on a failure path and the only honest answer to
   * them is `MAIL_UNAVAILABLE` either way. A row that survives this is still pending, still
   * unseen by anybody, and revocable by hand — it grants nothing, because a pending invitation
   * never does.
   */
  private async discardInvitation(
    target: InvitationTarget,
    invitationId: string,
    reason: string,
  ): Promise<void> {
    try {
      await runScoped(this.database, this.scopeOf(target), async (tx) => {
        const revoked = await tx.query(
          `update invitations set status = 'revoked', revoked_at = now()
           where id = $1 and status = 'pending'`,
          [invitationId],
        );
        await this.audit.record(tx, {
          action: 'invitation.delivery_failed',
          outcome: 'failure',
          actorId: target.actorUserId,
          tenantId: target.tenantId,
          workspaceId: target.workspaceId,
          targetType: 'invitation',
          targetId: invitationId,
          reason,
          requestId: getRequestId() ?? null,
          metadata: { revokedInvitations: revoked.rowCount ?? 0 },
        });
      });
    } catch (error) {
      this.logger.error(
        { invitationId, err: error instanceof Error ? error.name : 'unknown' },
        'could not revoke an invitation whose mail failed',
      );
    }
  }

  // ── Store helpers ────────────────────────────────────────────────────────────

  /** The transaction scope a driver of this slice runs in: the verified tenant context. */
  private scopeOf(target: InvitationTarget): { userId: string; tenantId: string } {
    return { userId: target.actorUserId, tenantId: target.tenantId };
  }

  /**
   * Writes a pending invitation and returns the row the database stored.
   *
   * No `returning`: the new row would have to satisfy the SELECT policy, which is exactly the
   * trap `tenant.service.ts` documents. The id is generated here, the insert is checked for
   * `rowCount`, and the row is re-read inside the same transaction.
   */
  private async insertInvitation(
    tx: Transaction,
    target: InvitationTarget,
    input: {
      readonly email: string;
      readonly role: InvitationRoleId;
      readonly issued: IssuedInvitationToken;
    },
  ): Promise<Invitation> {
    const invitationId = randomUUID();
    const inserted = await tx.query(
      `insert into invitations
         (id, tenant_id, workspace_id, scope, email_normalized, role_id, token_hash, status,
          invited_by, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9)`,
      [
        invitationId,
        target.tenantId,
        target.workspaceId,
        target.scope,
        input.email,
        input.role,
        input.issued.hash,
        target.actorUserId,
        input.issued.expiresAt,
      ],
    );
    this.assertInvitationWritten(inserted.rowCount);

    const row = await this.selectInvitation(tx, invitationId);
    if (row === null) {
      throw new InvitationUnavailableError('invitation_write_refused');
    }
    return row;
  }

  /** Reads one invitation in the shape a client sees. `null` when the policy hides it. */
  private async selectInvitation(
    tx: Transaction,
    invitationId: string,
  ): Promise<Invitation | null> {
    const rows = (
      await tx.query<InvitationRow>(`select ${INVITATION_COLUMNS} from invitations where id = $1`, [
        invitationId,
      ])
    ).rows;
    const row = rows[0];
    return row === undefined ? null : this.toInvitation(row);
  }

  /**
   * Reads and locks one invitation *within this target*.
   *
   * The scope predicates are part of the lookup rather than a check afterwards: an invitation
   * belonging to another tenant, or a tenant-level invitation named by a workspace
   * administrator, is reported as absent. Under RLS an unreadable row also simply is not there,
   * so the two refusals cannot be told apart from outside.
   */
  private async lockInvitation(
    tx: Transaction,
    target: InvitationTarget,
    invitationId: string,
  ): Promise<InvitationRow> {
    if (!UUID_PATTERN.test(invitationId)) {
      throw new InvitationNotFoundError();
    }
    const rows = (
      await tx.query<InvitationRow>(
        `select ${INVITATION_COLUMNS}
         from invitations
         where id = $1
           and tenant_id = $2
           and ($3::uuid is null or workspace_id = $3)
         for update`,
        [invitationId, target.tenantId, target.workspaceId],
      )
    ).rows;
    const row = rows[0];
    if (row === undefined) {
      throw new InvitationNotFoundError();
    }
    return row;
  }

  /** Refuses an invitation row that is no longer pending, by the state it is in. */
  private assertPendingStatus(row: InvitationRow): void {
    if (row.status !== 'pending') {
      throw new InvitationUnusableError(refusalForStatus(row.status));
    }
  }

  /**
   * Refuses to invite somebody who already holds the membership it would create (INV-147).
   *
   * The lookup is by address because the invitation names an address, not an account: an
   * address with no account is exactly who this flow exists for. A *live* membership is a
   * conflict — the invitation would grant nothing and the mail would ask for an action that is
   * already done. A `removed` membership is not: re-invitation is the documented way back, and
   * acceptance reactivates that row rather than creating a second one.
   */
  private async assertTargetNotMember(
    tx: Transaction,
    target: InvitationTarget,
    email: string,
  ): Promise<void> {
    if (target.scope === 'workspace') {
      const existing = (
        await tx.query<{ status: string }>(
          `select wm.status
           from workspace_memberships wm
           join users u on u.id = wm.user_id
           where wm.tenant_id = $1 and wm.workspace_id = $2 and u.email_normalized = $3`,
          [target.tenantId, target.workspaceId, email],
        )
      ).rows[0];
      if (existing !== undefined && existing.status === 'active') {
        throw new InvitationTargetExistsError();
      }
      return;
    }

    const existing = (
      await tx.query<{ status: string }>(
        `select m.status
         from tenant_memberships m
         join users u on u.id = m.user_id
         where m.tenant_id = $1 and u.email_normalized = $2`,
        [target.tenantId, email],
      )
    ).rows[0];
    if (existing !== undefined && existing.status === 'active') {
      throw new InvitationTargetExistsError();
    }
  }

  /**
   * Retires every pending invitation for the same address and target.
   *
   * Supersession is a status change, never a delete: `0004` grants no DELETE policy on
   * `invitations`, and "we invited this address, then replaced it" is worth keeping. The retired
   * rows are audited individually, so the trail says which token died.
   */
  private async supersedePending(
    tx: Transaction,
    target: InvitationTarget,
    email: string,
  ): Promise<void> {
    const rows = (
      await tx.query<{ id: string }>(
        `select id from invitations
         where tenant_id = $1
           and workspace_id is not distinct from $2::uuid
           and email_normalized = $3
           and status = 'pending'
         for update`,
        [target.tenantId, target.workspaceId, email],
      )
    ).rows;
    if (rows.length === 0) {
      return;
    }
    const updated = await tx.query(
      `update invitations set status = 'revoked', revoked_at = now()
       where id = any($1::uuid[]) and status = 'pending'`,
      [rows.map((row) => row.id)],
    );
    this.assertInvitationWritten(updated.rowCount);
    for (const row of rows) {
      await this.audit.record(tx, {
        action: 'invitation.superseded',
        outcome: 'success',
        actorId: target.actorUserId,
        tenantId: target.tenantId,
        workspaceId: target.workspaceId,
        targetType: 'invitation',
        targetId: row.id,
        reason: 'superseded_by_new_invitation',
        requestId: getRequestId() ?? null,
      });
    }
  }

  /**
   * Retires invitations whose lifetime has run out, and audits each one.
   *
   * Lazily, on the paths that read or act on invitations: a background sweeper is a later phase's
   * job, and until then an expired row must not be *usable* — which the acceptance checks
   * already guarantee — and must not be reported as pending, which is what this fixes.
   */
  private async retireExpired(tx: Transaction, target: InvitationTarget): Promise<void> {
    const rows = (
      await tx.query<{ id: string; workspace_id: string | null }>(
        `select id, workspace_id from invitations
         where tenant_id = $1
           and ($2::uuid is null or workspace_id = $2)
           and status = 'pending'
           and expires_at <= now()
         order by expires_at asc
         limit $3`,
        [target.tenantId, target.workspaceId, InvitationsService.SWEEP_LIMIT],
      )
    ).rows;
    for (const row of rows) {
      await this.markExpired(tx, {
        id: row.id,
        tenantId: target.tenantId,
        workspaceId: row.workspace_id,
      });
    }
  }

  /** Moves one pending invitation to `expired` and records it. */
  private async markExpired(
    tx: Transaction,
    input: { readonly id: string; readonly tenantId: string; readonly workspaceId: string | null },
  ): Promise<void> {
    const updated = await tx.query(
      `update invitations set status = 'expired'
       where id = $1 and status = 'pending'`,
      [input.id],
    );
    if ((updated.rowCount ?? 0) === 0) {
      // Somebody already moved it (a concurrent acceptance, an earlier sweep). Not an error: the
      // caller re-reads state rather than assuming its own.
      return;
    }
    await this.audit.record(tx, {
      action: 'invitation.expired',
      outcome: 'success',
      actorType: 'system',
      actorId: null,
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      targetType: 'invitation',
      targetId: input.id,
      reason: 'expired',
      requestId: getRequestId() ?? null,
    });
  }

  /**
   * Adopts the invitation's tenant for the remainder of an acceptance transaction.
   *
   * The invitation is found with no tenant context (that is the only way an invitee can see it),
   * but every write it authorises is tenant-owned, and `0004` gates those on `app.tenant_id`. The
   * setting is written transaction-locally and read back, so a context that did not land aborts
   * before the first write rather than silently affecting nothing.
   */
  private async adoptTenant(tx: Transaction, tenantId: string): Promise<void> {
    await tx.query(`select set_config($1, $2, true)`, [SCOPE_SETTING_KEYS.tenantId, tenantId]);
    const applied = (
      await tx.query<{ tenant_setting: string | null }>(
        `select current_setting($1, true) as tenant_setting`,
        [SCOPE_SETTING_KEYS.tenantId],
      )
    ).rows[0];
    if ((applied?.tenant_setting ?? '') !== tenantId) {
      throw new InvitationUnavailableError('scope_not_applied');
    }
  }

  /** The invitee's account, read from `users` (a global table carrying no tenant policy). */
  private async readAccount(
    tx: Transaction,
    userId: string,
  ): Promise<{ email_normalized: string; email_verified_at: Date | null } | null> {
    const row = (
      await tx.query<{ email_normalized: string; email_verified_at: Date | null }>(
        `select email_normalized, email_verified_at from users where id = $1`,
        [userId],
      )
    ).rows[0];
    return row ?? null;
  }

  /**
   * The tenant, and for a workspace invitation the workspace, the acceptance would join.
   *
   * `null` means "not in a state that can take members": a suspended tenant, an archived or
   * suspended workspace. Refusing is the only reading that cannot widen access, and the reason a
   * client sees stays generic so it does not describe a tenant's health to a stranger.
   */
  private async readAcceptTarget(
    tx: Transaction,
    ids: { readonly tenantId: string; readonly workspaceId: string | null },
  ): Promise<{ readonly tenantName: string } | null> {
    const tenant = (
      await tx.query<{ name: string; status: string }>(
        `select name, status from tenants where id = $1`,
        [ids.tenantId],
      )
    ).rows[0];
    if (tenant === undefined || tenant.status !== 'active') {
      return null;
    }
    if (ids.workspaceId !== null) {
      const workspace = (
        await tx.query<{ status: string }>(`select status from workspaces where id = $1`, [
          ids.workspaceId,
        ])
      ).rows[0];
      if (workspace === undefined || workspace.status !== 'active') {
        return null;
      }
    }
    return { tenantName: tenant.name };
  }

  // ── Membership grants ────────────────────────────────────────────────────────

  /**
   * Ensures the invitee holds an active tenant membership, under a row lock.
   *
   * `tenant_memberships_unique (tenant_id, user_id)` means there is at most one row, ever, so
   * re-invitation reuses it: a `removed` row is reactivated with the invited role, an `active`
   * row is left exactly as it is (an invitation never silently changes a live role — that is
   * `*.members.update_role`, a different authority), and a `suspended` row refuses, because
   * accepting an invitation is not a way to undo a suspension.
   */
  private async grantTenantMembership(
    tx: Transaction,
    input: { readonly tenantId: string; readonly userId: string; readonly role: InvitationRoleId },
  ): Promise<MembershipGrant> {
    const existing = (
      await tx.query<{ role_id: string; status: string }>(
        `select role_id, status from tenant_memberships
         where tenant_id = $1 and user_id = $2
         for update`,
        [input.tenantId, input.userId],
      )
    ).rows[0];

    if (existing === undefined) {
      const inserted = await tx.query(
        `insert into tenant_memberships (id, tenant_id, user_id, role_id, status)
         values ($1, $2, $3, $4, 'active')`,
        [randomUUID(), input.tenantId, input.userId, input.role],
      );
      assertRowWritten(inserted.rowCount, 'membership_write_refused');
      return { created: true, changed: true, role: this.narrowRole(input.role) };
    }
    if (existing.status === 'active') {
      return { created: false, changed: false, role: this.narrowRole(existing.role_id) };
    }
    if (existing.status === 'suspended') {
      throw new InvitationUnusableError('membership_suspended');
    }

    const reactivated = await tx.query(
      `update tenant_memberships set status = 'active', role_id = $3, updated_at = now()
       where tenant_id = $1 and user_id = $2`,
      [input.tenantId, input.userId, input.role],
    );
    assertRowWritten(reactivated.rowCount, 'membership_write_refused');
    return { created: false, changed: true, role: this.narrowRole(input.role) };
  }

  /** The same rule for a workspace membership, keyed on `(workspace_id, user_id)`. */
  private async grantWorkspaceMembership(
    tx: Transaction,
    input: {
      readonly tenantId: string;
      readonly workspaceId: string;
      readonly userId: string;
      readonly role: InvitationRoleId;
    },
  ): Promise<MembershipGrant> {
    const existing = (
      await tx.query<{ role_id: string; status: string }>(
        `select role_id, status from workspace_memberships
         where tenant_id = $1 and workspace_id = $2 and user_id = $3
         for update`,
        [input.tenantId, input.workspaceId, input.userId],
      )
    ).rows[0];

    if (existing === undefined) {
      const inserted = await tx.query(
        `insert into workspace_memberships (id, tenant_id, workspace_id, user_id, role_id, status)
         values ($1, $2, $3, $4, $5, 'active')`,
        [randomUUID(), input.tenantId, input.workspaceId, input.userId, input.role],
      );
      assertRowWritten(inserted.rowCount, 'workspace_write_refused');
      return { created: true, changed: true, role: this.narrowRole(input.role) };
    }
    if (existing.status === 'active') {
      return { created: false, changed: false, role: this.narrowRole(existing.role_id) };
    }
    if (existing.status === 'suspended') {
      throw new InvitationUnusableError('membership_suspended');
    }

    const reactivated = await tx.query(
      `update workspace_memberships set status = 'active', role_id = $4, updated_at = now()
       where tenant_id = $1 and workspace_id = $2 and user_id = $3`,
      [input.tenantId, input.workspaceId, input.userId, input.role],
    );
    assertRowWritten(reactivated.rowCount, 'workspace_write_refused');
    return { created: false, changed: true, role: this.narrowRole(input.role) };
  }

  // ── Small helpers ────────────────────────────────────────────────────────────

  /** The names an invitation mail needs, read inside the transaction that can see them. */
  private async readTargetNames(tx: Transaction, target: InvitationTarget): Promise<TargetNames> {
    const actor = (
      await tx.query<{ display_name: string | null; email_display: string }>(
        `select display_name, email_display from users where id = $1`,
        [target.actorUserId],
      )
    ).rows[0];
    const tenant = (
      await tx.query<{ name: string }>(`select name from tenants where id = $1`, [target.tenantId])
    ).rows[0];
    if (tenant === undefined) {
      throw new TenancyUnavailableError('unreadable_state');
    }

    let workspaceName: string | null = null;
    if (target.workspaceId !== null) {
      const workspace = (
        await tx.query<{ name: string; status: string }>(
          `select name, status from workspaces where id = $1 and tenant_id = $2`,
          [target.workspaceId, target.tenantId],
        )
      ).rows[0];
      if (workspace === undefined) {
        throw new TenancyUnavailableError('unreadable_state');
      }
      if (workspace.status === 'archived') {
        // An archived workspace refuses privileged changes, and inviting into it is one.
        throw new WorkspaceArchivedError('workspace_archived');
      }
      workspaceName = workspace.name;
    }

    return {
      invitedByName: actor?.display_name ?? actor?.email_display ?? 'A teammate',
      organisationName: tenant.name,
      workspaceName,
    };
  }

  /**
   * Where the client should send the invitee after acceptance.
   *
   * The token's target is the default and the only thing this API chooses. A supplied path is
   * honoured only if it is same-origin (INV-148): the contract already rejects anything else, and
   * this re-checks, because a redirect target is too dangerous to depend on one layer.
   */
  private redirectPath(tenantId: string, requested: string | undefined): string {
    const fallback = `/tenants/${tenantId}`;
    if (requested === undefined) {
      return fallback;
    }
    return isSafeReturnPath(requested) ? requested : fallback;
  }

  /** Records a refused acceptance in its own transaction, so it survives the refusal. */
  private async recordAcceptDenied(input: {
    readonly reason: InvitationUnusableReason | InvitationMissingReason;
    readonly actorId: string;
    readonly tenantId: string | null;
    readonly workspaceId: string | null;
    readonly invitationId: string | null;
  }): Promise<void> {
    await this.audit.recordDetached({
      action: 'invitation.accept_denied',
      outcome: 'denied',
      actorId: input.actorId,
      tenantId: input.tenantId,
      workspaceId: input.workspaceId,
      targetType: input.invitationId === null ? null : 'invitation',
      targetId: input.invitationId,
      reason: input.reason,
      requestId: getRequestId() ?? null,
    });
  }

  /**
   * Narrows a role to the catalogue the *scope* uses.
   *
   * The route schemas already do this, so reaching the refusal means a controller and this
   * service disagree about which catalogue applies — a wiring defect, answered as a 400 rather
   * than by storing a role that belongs to another namespace.
   */
  private roleForScope(scope: InvitationScope, role: InvitationRoleId): InvitationRoleId {
    const allowed = scope === 'tenant' ? TENANT_INVITABLE_ROLES : WORKSPACE_INVITABLE_ROLES;
    if (!allowed.includes(role)) {
      throw new ValidationFailedError([
        { path: 'role', message: 'role_not_assignable_in_this_scope' },
      ]);
    }
    return role;
  }

  /** `rowCount` is the only signal an RLS-refused write gives; anything but one is a refusal. */
  private assertInvitationWritten(rowCount: number | null | undefined): void {
    if ((rowCount ?? 0) !== 1) {
      throw new InvitationUnavailableError('invitation_write_refused');
    }
  }

  /**
   * Narrows a stored role id to the catalogue.
   *
   * A membership row's role is a foreign key to `roles`, which also holds the platform roles. A
   * value this build cannot place in the tenant or workspace catalogue is not something a
   * response may echo or a decision may reason about, so it refuses rather than passes through.
   */
  private narrowRole(value: string): InvitationRoleId {
    if (!isInvitationRole(value)) {
      this.logger.error('a membership row names a role outside the catalogue');
      throw new InvitationUnavailableError('unreadable_state');
    }
    return value;
  }

  /** A row as a client sees it, or a fail-closed refusal when it is outside the catalogue. */
  private toInvitation(row: InvitationRow): Invitation {
    if (
      !isInvitationScope(row.scope) ||
      !isInvitationStatus(row.status) ||
      !isInvitationRole(row.role_id)
    ) {
      this.logger.error({ invitationId: row.id }, 'invitation row is outside the catalogue');
      throw new InvitationUnavailableError('unreadable_state');
    }
    return {
      id: row.id,
      scope: row.scope,
      workspaceId: row.workspace_id,
      email: row.email_normalized,
      role: row.role_id,
      status: row.status,
      createdAt: row.created_at.toISOString(),
      expiresAt: row.expires_at.toISOString(),
      revokedAt: row.revoked_at === null ? null : row.revoked_at.toISOString(),
      acceptedAt: row.consumed_at === null ? null : row.consumed_at.toISOString(),
    };
  }
}

/**
 * Which membership surface an administrator action is about.
 *
 * Built from a guard-verified context, never from a body: `workspaceId` is null exactly when the
 * route was tenant-scoped, and the driver predicates of this service depend on that.
 */
export interface InvitationTarget {
  readonly actorUserId: string;
  readonly tenantId: string;
  /** Null for a tenant-scope invitation; the workspace id for a workspace-scope one. */
  readonly workspaceId: string | null;
  readonly scope: InvitationScope;
}

/** An invitation plus the names its mail needs. */
interface CreatedInvitation {
  readonly invitation: Invitation;
  readonly names: TargetNames;
}

/** What one membership grant did, so the audit row and the response can say so. */
interface MembershipGrant {
  readonly created: boolean;
  readonly changed: boolean;
  readonly role: InvitationRoleId;
}

/** The names an invitation mail needs. */
interface TargetNames {
  readonly invitedByName: string;
  readonly organisationName: string;
  readonly workspaceName: string | null;
}

/** Result of an acceptance transaction: a grant, or a refusal thrown after the commit. */
type AcceptOutcome =
  | {
      readonly kind: 'accepted';
      readonly tenantId: string;
      readonly tenantName: string;
      readonly workspaceId: string | null;
      readonly role: InvitationRoleId;
      readonly returnPath: string | undefined;
    }
  | {
      readonly kind: 'refused';
      readonly reason: InvitationUnusableReason | InvitationMissingReason;
      readonly row: InvitationRow | null;
    };

/** `invitations` row as this service selects it. */
interface InvitationRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly workspace_id: string | null;
  readonly scope: string;
  readonly email_normalized: string;
  readonly role_id: string;
  readonly status: string;
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly consumed_at: Date | null;
  readonly revoked_at: Date | null;
}

/** Every column this service reads, in one place so a `select` cannot drift from its mapper. */
const INVITATION_COLUMNS = `id, tenant_id, workspace_id, scope, email_normalized, role_id, status,
          created_at, expires_at, consumed_at, revoked_at`;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The roles an invitation may name at tenant scope. `tenant_owner` is ownership transfer. */
const TENANT_INVITABLE_ROLES: readonly InvitationRoleId[] = ['tenant_admin', 'tenant_member'];

/** The roles an invitation may name at workspace scope. */
const WORKSPACE_INVITABLE_ROLES: readonly InvitationRoleId[] = [
  'workspace_admin',
  'workspace_editor',
  'workspace_operator',
  'workspace_viewer',
];

/**
 * The tenant role a workspace invitation confers.
 *
 * A workspace invitation adds a person to *one workspace*: it must not hand them a tenant role of
 * their own choosing, or an invitation to a workspace would become a tenant promotion.
 * `tenant_member` is the catalogue's "present in the tenant, sees nothing without a workspace
 * role" and is exactly what the invitation means.
 */
const TENANT_ROLE_FOR_WORKSPACE_GUESTS: InvitationRoleId = 'tenant_member';

/** Maps a stored status onto the refusal it produces. */
function refusalForStatus(status: string): InvitationUnusableReason {
  if (status === 'accepted') {
    return 'invitation_accepted';
  }
  if (status === 'expired') {
    return 'invitation_expired';
  }
  return 'invitation_revoked';
}

function isInvitationScope(value: string): value is InvitationScope {
  return (INVITATION_SCOPES as readonly string[]).includes(value);
}

function isInvitationStatus(value: string): value is InvitationStatus {
  return (INVITATION_STATUSES as readonly string[]).includes(value);
}

function isInvitationRole(value: string): value is InvitationRoleId {
  return (INVITATION_ROLE_IDS as readonly string[]).includes(value);
}

/** A human label for the invitation mail, naming the workspace when there is one. */
function roleLabel(role: InvitationRoleId, workspaceName: string | null): string {
  const labels: Record<InvitationRoleId, string> = {
    tenant_owner: 'the owner',
    tenant_admin: 'an administrator',
    tenant_member: 'a member',
    workspace_admin: 'a workspace administrator',
    workspace_editor: 'a workspace editor',
    workspace_operator: 'a workspace operator',
    workspace_viewer: 'a workspace viewer',
  };
  const label = labels[role];
  return workspaceName === null ? label : `${label} of the ${workspaceName} workspace`;
}
