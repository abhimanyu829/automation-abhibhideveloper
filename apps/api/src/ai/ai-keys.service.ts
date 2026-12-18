import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type {
  AiAccessKeySummary,
  AiWorkspaceAccessResponse,
  IssueAiAccessKeyRequest,
  IssuedAiAccessKeyResponse,
} from '@saas/contracts';
import type { Transaction } from '../database/transaction';
import { DatabaseService } from '../database/database.service';
import { withTransaction } from '../database/transaction';
import { runScoped } from '../tenancy/scoped-transaction';
import { AuditService } from '../audit/audit.service';
import type { PlatformContext } from '../authorization/contexts';
import { aiConflict, aiKeyInvalid } from './ai.errors';

/**
 * Workspace-scoped machine credentials.
 *
 * The security properties, and where each one lives:
 *
 *  - **The raw secret exists once.** It is returned in the issue response and never stored: the row
 *    holds `sha256(secret)` and a display prefix. Looking at the database gives an attacker nothing to
 *    present.
 *  - **Identity comes from the row.** `resolve()` takes a raw secret, hashes it, and returns the binding
 *    stored at issue time. Nothing in the request can influence the tenant or workspace.
 *  - **Revocation is immediate.** A revoked or expired key fails the resolve, so the very next request
 *    is refused without any cache to invalidate.
 *  - **One code for every failure.** Unknown, revoked, expired and malformed all answer
 *    `AI_KEY_INVALID`: distinguishing them would tell an attacker that a guessed key once existed.
 */

/** The header a machine caller presents. Never `Authorization: Bearer`, which the session guard owns. */
export const AI_KEY_HEADER = 'x-ai-key';

const SECRET_PREFIX = 'saaskey_';
const KEY_BYTES = 32;

interface KeyRow {
  readonly id: string;
  readonly key_prefix: string;
  readonly tenant_id: string;
  readonly workspace_id: string;
  readonly status: string;
  readonly expires_at: Date | null;
  readonly created_at: Date;
  readonly revoked_at: Date | null;
  readonly last_used_at: Date | null;
}

/** What a presented key resolves to. Immutable: the request path never mutates its identity. */
export interface AiKeyBinding {
  readonly keyId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  /** The staff user who issued the key, used as the transaction scope principal. */
  readonly issuedByUserId: string | null;
}

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

@Injectable()
export class AiAccessKeyService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private run<T>(context: PlatformContext, work: (tx: Transaction) => Promise<T>): Promise<T> {
    return runScoped(this.database, { userId: context.userId, tenantId: null }, work);
  }

  async list(context: PlatformContext): Promise<readonly AiAccessKeySummary[]> {
    const rows = await this.run(context, async (tx) => {
      const result = await tx.query<KeyRow>(
        `select id, key_prefix, tenant_id, workspace_id, status, expires_at, created_at, revoked_at,
                last_used_at
           from ai_access_keys
          order by created_at desc`,
      );
      return result.rows;
    });
    return rows.map((row) => this.toSummary(row));
  }

  /**
   * Issues a key for one workspace.
   *
   * The binding is verified against the tenancy tables first: issuing a credential for a workspace that
   * does not exist (or belongs to another tenant) would produce a key that can only ever fail, and
   * silently succeeding would hide a caller's mistake.
   */
  async issue(
    context: PlatformContext,
    input: IssueAiAccessKeyRequest,
  ): Promise<IssuedAiAccessKeyResponse> {
    const secret = `${SECRET_PREFIX}${randomBytes(KEY_BYTES).toString('base64url')}`;
    const prefix = `${SECRET_PREFIX}${hashSecret(secret).slice(0, 8)}`;
    const secretSha256 = hashSecret(secret);

    // Tenant-scoped, not staff-scoped: the binding is verified against `workspaces`, whose policy admits
    // only the owning tenant. `app_is_platform_staff()` is evaluated from the caller's membership, so the
    // writes below are still authorized as staff.
    return runScoped(
      this.database,
      { userId: context.userId, tenantId: input.tenantId },
      async (tx) => {
        const workspace = await tx.query<{ id: string }>(
          `select w.id from workspaces w where w.id = $1 and w.tenant_id = $2`,
          [input.workspaceId, input.tenantId],
        );
        if (workspace.rows[0] === undefined) {
          throw aiConflict('workspace_not_in_tenant');
        }
        const inserted = await tx.query<KeyRow>(
          `insert into ai_access_keys
           (id, tenant_id, workspace_id, key_prefix, secret_sha256, expires_at, created_by_user_id)
         values (gen_random_uuid(), $1, $2, $3, $4,
                 case when $5::int is null then null else now() + make_interval(days => $5::int) end,
                 $6)
         returning id, key_prefix, tenant_id, workspace_id, status, expires_at, created_at, revoked_at,
                   last_used_at`,
          [
            input.tenantId,
            input.workspaceId,
            prefix,
            secretSha256,
            input.expiresInDays,
            context.userId,
          ],
        );
        const row = inserted.rows[0];
        if (row === undefined) {
          throw aiConflict('key_not_written');
        }
        await this.audit.record(tx, {
          action: 'ai.key.issued',
          outcome: 'success',
          actorType: 'platform_staff',
          actorId: context.userId,
          tenantId: input.tenantId,
          workspaceId: input.workspaceId,
          targetType: 'ai_access_key',
          targetId: row.id,
          // The prefix identifies the key to a human; the secret is not recorded anywhere.
          metadata: { keyPrefix: row.key_prefix, expiresAt: row.expires_at?.toISOString() ?? null },
        });
        return {
          id: row.id,
          keyPrefix: row.key_prefix,
          tenantId: row.tenant_id,
          workspaceId: row.workspace_id,
          expiresAt: row.expires_at === null ? null : row.expires_at.toISOString(),
          createdAt: row.created_at.toISOString(),
          secret,
          warning: 'shown_once' as const,
        };
      },
    );
  }

  /**
   * Revokes a key.
   *
   * Revocation is a status change, never a delete: the row is the evidence that the credential existed
   * and who retired it.
   */
  async revoke(context: PlatformContext, keyId: string): Promise<AiAccessKeySummary> {
    // The binding is read first, because the write must happen inside the key's own tenant scope:
    // `audit_events` accepts a tenant-scoped row only from a transaction carrying that tenant.
    const binding = await this.run(context, async (tx) => {
      const result = await tx.query<{ tenant_id: string }>(
        `select tenant_id from ai_access_keys where id = $1`,
        [keyId],
      );
      return result.rows[0] ?? null;
    });
    if (binding === null) {
      throw aiConflict('key_not_active');
    }

    return runScoped(
      this.database,
      { userId: context.userId, tenantId: binding.tenant_id },
      async (tx) => {
        const result = await tx.query<KeyRow>(
          `update ai_access_keys
            set status = 'revoked', revoked_at = now(), revoked_by_user_id = $2
          where id = $1 and status = 'active'
          returning id, key_prefix, tenant_id, workspace_id, status, expires_at, created_at, revoked_at,
                    last_used_at`,
          [keyId, context.userId],
        );
        const row = result.rows[0];
        if (row === undefined) {
          // Already revoked, or never existed. Both answer the same way: there is nothing to revoke.
          throw aiConflict('key_not_active');
        }
        await this.audit.record(tx, {
          action: 'ai.key.revoked',
          outcome: 'success',
          actorType: 'platform_staff',
          actorId: context.userId,
          tenantId: row.tenant_id,
          workspaceId: row.workspace_id,
          targetType: 'ai_access_key',
          targetId: row.id,
          metadata: { keyPrefix: row.key_prefix },
        });
        return this.toSummary(row);
      },
    );
  }

  /**
   * Resolves a presented secret to its immutable binding.
   *
   * Deliberately runs **unscoped** (`scope: null`): the binding is what establishes the tenant, so a
   * tenant-scoped transaction is impossible before it exists. The `ai_access_keys_select_resolve`
   * policy in migration 0011 permits exactly this one read, and it returns a binding — not a secret —
   * which is why the read is safe without a scope.
   */
  async resolve(rawSecret: string): Promise<AiKeyBinding | null> {
    if (!rawSecret.startsWith(SECRET_PREFIX) || rawSecret.length < 20 || rawSecret.length > 200) {
      return null;
    }
    const digest = hashSecret(rawSecret);
    const client = await this.database.connect();
    try {
      return await withTransaction(client, null, async (tx) => {
        const result = await tx.query<{
          id: string;
          tenant_id: string;
          workspace_id: string;
          status: string;
          expires_at: Date | null;
          created_by_user_id: string | null;
        }>(
          `select id, tenant_id, workspace_id, status, expires_at, created_by_user_id
             from ai_access_keys
            where secret_sha256 = $1`,
          [digest],
        );
        const row = result.rows[0];
        if (row === undefined) {
          return null;
        }
        if (row.status !== 'active') {
          return null;
        }
        if (row.expires_at !== null && row.expires_at.getTime() <= Date.now()) {
          return null;
        }
        // Bookkeeping only: the last-used timestamp is useful for an operator and carries no identity.
        // Failure to record it must not deny a valid request, so it is best-effort by design.
        try {
          await tx.query(`update ai_access_keys set last_used_at = now() where id = $1`, [row.id]);
        } catch {
          // Intentionally swallowed: usage accounting must not be gated on this write.
        }
        return {
          keyId: row.id,
          tenantId: row.tenant_id,
          workspaceId: row.workspace_id,
          issuedByUserId: row.created_by_user_id,
        };
      });
    } finally {
      client.release();
    }
  }

  /** The workspace's own view of its access: enabled state, models, limits. */
  async accessForWorkspace(
    context: PlatformContext,
    tenantId: string,
    workspaceId: string,
  ): Promise<AiWorkspaceAccessResponse | null> {
    const row = await this.run(context, async (tx) => {
      const result = await tx.query<{
        enabled: boolean;
        allowed_model_aliases: unknown;
        default_model_alias: string | null;
        requests_per_minute: number;
        max_output_tokens: number;
        budget_period: string;
        budget_limit_minor: string | null;
        budget_currency: string;
        tenant_id: string;
        workspace_id: string;
      }>(
        `select enabled, allowed_model_aliases, default_model_alias, requests_per_minute,
                max_output_tokens, budget_period, budget_limit_minor, budget_currency, tenant_id,
                workspace_id
           from ai_workspace_policies
          where tenant_id = $1 and workspace_id = $2`,
        [tenantId, workspaceId],
      );
      return result.rows[0] ?? null;
    });
    if (row === null) {
      return null;
    }
    return {
      tenantId: row.tenant_id,
      workspaceId: row.workspace_id,
      enabled: row.enabled,
      allowedModelAliases: Array.isArray(row.allowed_model_aliases)
        ? row.allowed_model_aliases.filter((entry): entry is string => typeof entry === 'string')
        : [],
      defaultModelAlias: row.default_model_alias,
      requestsPerMinute: row.requests_per_minute,
      maxOutputTokens: row.max_output_tokens,
      budgetPeriod: row.budget_period === 'daily' ? 'daily' : 'monthly',
      budgetLimitMinor: row.budget_limit_minor === null ? null : Number(row.budget_limit_minor),
      budgetCurrency: row.budget_currency,
    };
  }

  /** Refuses a key that resolved to nothing. Kept here so the reason token stays in one place. */
  static invalid(reason: string): Error {
    return aiKeyInvalid(reason) as unknown as Error;
  }

  private toSummary(row: KeyRow): AiAccessKeySummary {
    return {
      id: row.id,
      keyPrefix: row.key_prefix,
      tenantId: row.tenant_id,
      workspaceId: row.workspace_id,
      status: row.status === 'revoked' ? 'revoked' : 'active',
      expiresAt: row.expires_at === null ? null : row.expires_at.toISOString(),
      createdAt: row.created_at.toISOString(),
      revokedAt: row.revoked_at === null ? null : row.revoked_at.toISOString(),
      lastUsedAt: row.last_used_at === null ? null : row.last_used_at.toISOString(),
    };
  }
}
