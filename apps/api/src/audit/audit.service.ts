import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Logger } from 'pino';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { DatabaseService } from '../database/database.service';
import { withTransaction, type Transaction } from '../database/transaction';

/**
 * The security record.
 *
 * Every sensitive transition in this platform writes one row here: authentication,
 * session lifecycle, password and MFA changes, membership and role changes, invitation
 * lifecycle, and every refusal that matters. `audit_events` is append-only — migration
 * 0004 revokes UPDATE and DELETE and installs a trigger — so an attacker who reaches the
 * application role still cannot rewrite history.
 *
 * Two design points are load-bearing:
 *
 *  1. `record` takes an existing transaction. The audit row therefore commits or rolls
 *     back with the state change it describes; there is no window in which a change
 *     happened and its record did not.
 *  2. Metadata is filtered, not trusted. Callers pass objects that sometimes carry
 *     request material, and a single `token` key in this table would be a permanent leak
 *     — the table has no update and no delete. The allow-list below is the only path.
 */

/** What happened, from the platform's point of view. */
export type AuditOutcome = 'success' | 'denied' | 'failure';

/** Who acted. `system` is for work the platform performed on its own behalf. */
export type AuditActorType = 'user' | 'platform_staff' | 'system';

export interface AuditEvent {
  /** Dotted action name, e.g. `auth.login`, `tenant.member.role_changed`. */
  readonly action: string;
  readonly outcome: AuditOutcome;
  readonly actorType?: AuditActorType;
  readonly actorId?: string | null;
  readonly tenantId?: string | null;
  readonly workspaceId?: string | null;
  readonly targetType?: string | null;
  readonly targetId?: string | null;
  /** Machine-readable cause for a denial or failure. Never user-facing prose. */
  readonly reason?: string | null;
  readonly requestId?: string | null;
  /** Retained detail. Filtered by `sanitizeMetadata` before it reaches the database. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Keys whose value may never reach an audit row, whatever the caller intended.
 *
 * Phase 5 widened this deliberately. The Activepieces integration has to be able to *talk* about a
 * platform/project API key, a signing key reference, and an OAuth client secret in its own reasoning,
 * and a missing entry here would let one of them land in an append-only table the moment an audit
 * event carried one. `api_?key` and `private_?key` are the additions (`P5-200`).
 */
const FORBIDDEN_METADATA_KEY =
  /pass(word)?|secret|token|seed|recovery|otp|hash|cookie|authorization|credential|api_?key|private_?key|signing_?key/iu;

/** Bounds on stored metadata, so one call cannot bloat an append-only table. */
const MAX_METADATA_KEYS = 24;
const MAX_METADATA_VALUE_LENGTH = 256;
const MAX_METADATA_BYTES = 4096;

export type SanitizedMetadata = Record<string, string | number | boolean | null>;

/**
 * Reduces caller metadata to primitives that are safe to keep forever.
 *
 * Anything matching a credential-shaped key becomes the literal `[redacted]` rather than
 * being dropped: the presence of an attempt to store a secret is itself worth recording.
 */
export function sanitizeMetadata(
  input: Readonly<Record<string, unknown>> | undefined,
): SanitizedMetadata {
  if (input === undefined) {
    return {};
  }
  const output: SanitizedMetadata = {};
  let keys = 0;
  for (const [key, value] of Object.entries(input)) {
    if (keys >= MAX_METADATA_KEYS) {
      break;
    }
    const safeKey = key.slice(0, 64);
    if (FORBIDDEN_METADATA_KEY.test(key)) {
      output[safeKey] = '[redacted]';
      keys += 1;
      continue;
    }
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      output[safeKey] = value;
    } else if (typeof value === 'string') {
      output[safeKey] = value.slice(0, MAX_METADATA_VALUE_LENGTH);
    } else {
      // Objects and arrays are not stored: an audit row is a record of facts, not a dump.
      output[safeKey] = '[omitted]';
    }
    keys += 1;
  }
  // A hard byte ceiling keeps one pathological event from dominating the table.
  while (Buffer.byteLength(JSON.stringify(output), 'utf8') > MAX_METADATA_BYTES && keys > 0) {
    const lastKey = Object.keys(output).pop();
    if (lastKey === undefined) {
      break;
    }
    delete output[lastKey];
    keys -= 1;
  }
  return output;
}

@Injectable()
export class AuditService {
  private readonly logger: Logger;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    // Injected by explicit token: the test transform does not emit design:paramtypes, so a
    // class-typed parameter would arrive undefined.
    @Inject(DatabaseService) private readonly database: DatabaseService,
  ) {
    this.logger = rootLogger.child({ component: 'audit' });
  }

  /**
   * Appends an event inside the caller's transaction.
   *
   * Used by every state change: if the transaction rolls back, the record of the attempt
   * goes with it, which is the correct outcome — nothing happened.
   */
  async record(tx: Transaction, event: AuditEvent): Promise<string> {
    // The id is generated here rather than by the column default, and the insert returns
    // no rows. `insert ... returning` would have to satisfy the SELECT policy for the new
    // row, and a tenant-less event recorded with no tenant context is invisible to its own
    // author by design: the same trap that governs tenant bootstrap.
    const id = randomUUID();
    await tx.query(
      `insert into audit_events
         (id, actor_type, actor_id, tenant_id, workspace_id, action, target_type, target_id,
          outcome, request_id, metadata)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
      [
        id,
        event.actorType ?? (event.actorId ? 'user' : 'system'),
        event.actorId ?? null,
        event.tenantId ?? null,
        event.workspaceId ?? null,
        event.action,
        event.targetType ?? null,
        event.targetId ?? null,
        event.outcome,
        event.requestId ?? null,
        JSON.stringify(this.metadataFor(event)),
      ],
    );
    return id;
  }

  /**
   * Folds the outcome cause into the stored metadata.
   *
   * `audit_events` has no `reason` column, so a caller that sets `reason` used to have it
   * silently dropped: the field compiled, the row was written, and the cause of a denial
   * was lost. Recording it under `metadata.reason` is the honest alternative, and keeping it
   * here means no caller has to remember to do it.
   */
  private metadataFor(event: AuditEvent): SanitizedMetadata {
    const metadata = sanitizeMetadata(event.metadata);
    if (event.reason !== undefined && event.reason !== null && metadata['reason'] === undefined) {
      metadata['reason'] = String(event.reason).slice(0, MAX_METADATA_VALUE_LENGTH);
    }
    return metadata;
  }

  /**
   * Appends an event in its own transaction.
   *
   * Used where no transaction exists yet and none should be opened around user work: a
   * refused login, a rejected invitation token, a rate-limit refusal. Losing one of these
   * to a database outage is not a security regression (the refusal already happened), so
   * the failure is logged and swallowed rather than escalated to the caller.
   */
  async recordDetached(event: AuditEvent): Promise<void> {
    const client = await this.database.connect();
    try {
      await withTransaction(
        client,
        {
          userId: event.actorId ?? '',
          tenantId: this.uuidOrNull(event.tenantId),
        },
        async (tx) => {
          await this.record(tx, event);
        },
      );
    } catch (error) {
      this.logger.warn(
        {
          auditAction: event.action,
          auditOutcome: event.outcome,
          err: error instanceof Error ? error.name : 'unknown',
        },
        'audit event could not be persisted',
      );
    } finally {
      client.release();
    }
  }

  /**
   * The service only ever writes into a tenant it is already scoped to.
   *
   * The RLS policy on `audit_events` refuses a row whose `tenant_id` is not the current
   * tenant, so a malformed id would surface as a policy error. Normalising here keeps the
   * refusal explicit instead of incidental.
   */
  private uuidOrNull(value: string | null | undefined): string | null {
    if (value === null || value === undefined) {
      return null;
    }
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value)
      ? value
      : null;
  }

  /** True when audit writes are configured to be durable in this environment. */
  get isDurable(): boolean {
    return this.config.environment !== 'test';
  }
}
