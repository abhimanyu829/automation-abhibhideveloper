import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { SessionSummary } from '@saas/contracts';
import type { Logger } from 'pino';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { DatabaseService } from '../database/database.service';
import { withTransaction, type RequestScope, type Transaction } from '../database/transaction';
import { describeClient, generateSecret, hashSecret } from './secret';

/**
 * The single authoritative session mechanism.
 *
 * A session is a row in `auth_sessions` plus one opaque 256-bit secret held in an
 * `HttpOnly` cookie. The database stores only the SHA-256 of that secret (`token_hash`)
 * and the SHA-256 of a second, CSRF-specific secret, so a dump of this table yields
 * nothing replayable (ADR-011 §1-2).
 *
 * Four invariants this file exists to keep:
 *
 *  1. **One mechanism.** Rotation, revocation and expiry are one `UPDATE` each, which is
 *     what makes "sign out everywhere" and "the password changed, kill the sessions"
 *     immediate facts rather than cache-invalidation problems.
 *  2. **Rotation is atomic and race-proof.** `rotateIn` writes the new hash in a single
 *     statement guarded by the old hash, so a replayed old secret cannot re-win the
 *     session after a concurrent rotation: the loser's `UPDATE` matches no row.
 *  3. **Nothing secret leaves this file.** `listForUser` returns display metadata only —
 *     no hash, no secret, no CSRF material.
 *  4. **Composable transactions.** Every state change is available as `*In(tx, ...)` so a
 *     caller can make it part of a larger atomic change (password change = new hash +
 *     revoke others + rotate the caller, all or nothing) while still going through this
 *     module's SQL rather than a copy of it.
 *
 * Expiry is enforced from two independent bounds. `idle_expires_at` slides forward on
 * every use, capped by `absolute_expires_at`, so an active session cannot live forever
 * and an abandoned one dies quickly. The sliding write is `least(..., absolute_expires_at)`
 * in SQL as well as in JavaScript: a stale read can never produce an idle bound past the
 * absolute one, which is exactly what the `auth_sessions_expiry_ordered` constraint
 * refuses.
 */

/** Authentication level carried by a session. `mfa` means fully authenticated. */
export type AuthLevel = 'primary' | 'mfa';

/**
 * Why a presented secret was not accepted.
 *
 * Deliberately a closed set of labels so the guard can map each onto a public error
 * without ever guessing, and so no reason can accidentally carry a secret.
 */
export type SessionRefusalReason =
  'unknown' | 'revoked' | 'expired_idle' | 'expired_absolute' | 'user_not_active';

/** A session row joined with the owning account's status. */
export interface SessionRow {
  readonly id: string;
  readonly user_id: string;
  readonly csrf_secret_hash: string;
  readonly auth_level: string;
  readonly idle_expires_at: Date;
  readonly absolute_expires_at: Date;
  readonly revoked_at: Date | null;
  readonly user_status: string;
}

/** The verified facts of an accepted session. Never includes a secret. */
export interface ValidatedSession {
  readonly userId: string;
  readonly sessionId: string;
  readonly authLevel: AuthLevel;
  readonly csrfSecretHash: string;
}

/** The sliding-renewal write an accepted session needs. */
export interface SessionRenewal {
  readonly lastSeenAt: Date;
  readonly idleExpiresAt: Date;
}

export type SessionVerdict =
  | { readonly ok: true; readonly session: ValidatedSession; readonly renewal: SessionRenewal }
  | { readonly ok: false; readonly reason: SessionRefusalReason };

export interface CreateSessionInput {
  readonly userId: string;
  readonly userAgent: string | undefined;
  readonly authLevel: AuthLevel;
  /**
   * Shortens the idle bound for this session only.
   *
   * Used for the pre-MFA challenge session: it is a real session, but it must not live as
   * long as a fully authenticated one. It can only shorten the configured value.
   */
  readonly idleTimeoutMinutes?: number;
}

/** The raw secrets returned to the caller exactly once, plus the row identity. */
export interface CreatedSession {
  readonly sessionId: string;
  readonly secret: string;
  readonly csrfSecret: string;
  readonly idleExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

/** A freshly minted secret pair after rotation. */
export interface RotatedSession {
  readonly sessionId: string;
  readonly secret: string;
  readonly csrfSecret: string;
}

export interface RotateOptions {
  /**
   * The secret the caller is currently presenting.
   *
   * When supplied it becomes part of the `where` clause, so a rotation that loses a race
   * against another rotation (or against a logout) changes nothing.
   */
  readonly expectedSecret?: string | undefined;
  /** Upgrades the session's level. Omitted means "keep the current level". */
  readonly authLevel?: AuthLevel | undefined;
}

export interface RevokeAllOptions {
  /** Keeps one session alive — the caller's own, during a password change. */
  readonly exceptSessionId?: string | undefined;
}

/**
 * Runs scoped work in a transaction.
 *
 * A seam, not an abstraction: production uses the real pool through `withTransaction`,
 * and unit tests supply a fake `Transaction` so the expiry and rotation rules can be
 * exercised without a database being the point.
 */
export interface SessionTransactionRunner {
  run<T>(scope: RequestScope | null, work: (tx: Transaction) => Promise<T>): Promise<T>;
}

export interface SessionServiceOptions {
  readonly runner?: SessionTransactionRunner | undefined;
  readonly now?: (() => Date) | undefined;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** Every column a validation decision needs, in one round trip. */
const SESSION_BY_TOKEN_SQL = `
select s.id,
       s.user_id,
       s.csrf_secret_hash,
       s.auth_level,
       s.idle_expires_at,
       s.absolute_expires_at,
       s.revoked_at,
       u.status as user_status
  from auth_sessions s
  join users u on u.id = s.user_id
 where s.token_hash = $1
`;

/** The sliding renewal. Guarded by the token hash so a revoked session is not extended. */
const RENEW_SQL = `
update auth_sessions
   set last_seen_at = $2,
       idle_expires_at = least($3::timestamptz, absolute_expires_at)
 where token_hash = $1
   and revoked_at is null
`;

/**
 * The rotation statement.
 *
 * One statement for three reasons: the new hash is written atomically; the optional
 * `token_hash = $7` guard makes the old secret unusable the instant this commits; and
 * `auth_level` moves with it, so an MFA upgrade cannot be separated from the rotation
 * that authorises it.
 */
const ROTATE_SQL = `
update auth_sessions
   set token_hash = $2,
       csrf_secret_hash = $3,
       last_seen_at = $4,
       idle_expires_at = least($5::timestamptz, absolute_expires_at),
       auth_level = coalesce($6::text, auth_level),
       mfa_satisfied_at = case
         when coalesce($6::text, auth_level) = 'mfa' then coalesce(mfa_satisfied_at, $4)
         else mfa_satisfied_at
       end
 where id = $1
   and revoked_at is null
   and ($7::text is null or token_hash = $7::text)
`;

const REVOKE_SQL = `
update auth_sessions
   set revoked_at = $2, revoked_reason = $3
 where id = $1
   and revoked_at is null
`;

const REVOKE_OWNED_SQL = `
update auth_sessions
   set revoked_at = $3, revoked_reason = $4
 where id = $1
   and user_id = $2
   and revoked_at is null
`;

const REVOKE_ALL_SQL = `
update auth_sessions
   set revoked_at = $3, revoked_reason = $4
 where user_id = $1
   and revoked_at is null
   and ($2::uuid is null or id <> $2::uuid)
`;

const LIST_SQL = `
select id, created_at, last_seen_at, client_label
  from auth_sessions
 where user_id = $1
   and revoked_at is null
   and idle_expires_at > now()
   and absolute_expires_at > now()
 order by last_seen_at desc
 limit 200
`;

/** The IDLE bound, in milliseconds, from validated configuration. */
export function idleTimeoutMs(config: Pick<AppConfig, 'auth'>): number {
  return config.auth.sessionIdleTimeoutMinutes * MINUTE_MS;
}

/** The ABSOLUTE bound, in milliseconds, from validated configuration. */
export function absoluteTimeoutMs(config: Pick<AppConfig, 'auth'>): number {
  return config.auth.sessionAbsoluteTimeoutHours * HOUR_MS;
}

function authLevelOf(value: string): AuthLevel | null {
  return value === 'primary' || value === 'mfa' ? value : null;
}

/**
 * Decides whether a session row is still usable and, if so, what its renewal looks like.
 *
 * Kept as a pure function so the ordering of the four refusals is auditable in one place
 * and testable without a database. The order matters for diagnosis, not for security:
 * every branch refuses.
 */
export function evaluateSession(
  row: SessionRow,
  now: Date,
  config: Pick<AppConfig, 'auth'>,
): SessionVerdict {
  if (row.revoked_at !== null) {
    return { ok: false, reason: 'revoked' };
  }
  // A suspended, unverified or deleting account keeps its rows but loses every
  // credential: the status check sits before any expiry check so a suspension takes
  // effect immediately, not at the next idle timeout.
  if (row.user_status !== 'active') {
    return { ok: false, reason: 'user_not_active' };
  }
  const authLevel = authLevelOf(row.auth_level);
  if (authLevel === null) {
    // Unreachable through the table's check constraint; refusing is still the only safe
    // reading of a level this process does not understand.
    return { ok: false, reason: 'unknown' };
  }
  const nowMs = now.getTime();
  if (row.absolute_expires_at.getTime() <= nowMs) {
    return { ok: false, reason: 'expired_absolute' };
  }
  if (row.idle_expires_at.getTime() <= nowMs) {
    return { ok: false, reason: 'expired_idle' };
  }

  const proposedIdle = new Date(nowMs + idleTimeoutMs(config));
  const idleExpiresAt =
    proposedIdle.getTime() > row.absolute_expires_at.getTime()
      ? row.absolute_expires_at
      : proposedIdle;

  return {
    ok: true,
    session: {
      userId: row.user_id,
      sessionId: row.id,
      authLevel,
      csrfSecretHash: row.csrf_secret_hash,
    },
    renewal: { lastSeenAt: now, idleExpiresAt },
  };
}

/** The immutable part of a session row, planned before any statement runs. */
export interface SessionPlan {
  readonly sessionId: string;
  readonly clientLabel: string | null;
  readonly idleExpiresAt: Date;
  readonly absoluteExpiresAt: Date;
}

/** Plans the expiry bounds and the client label. Pure: the id is the only randomness. */
export function planSessionCreation(
  input: Pick<CreateSessionInput, 'userAgent' | 'idleTimeoutMinutes'>,
  now: Date,
  config: Pick<AppConfig, 'auth'>,
  sessionId: string = randomUUID(),
): SessionPlan {
  const configuredIdleMinutes = config.auth.sessionIdleTimeoutMinutes;
  // An override may only shorten the window: a caller cannot talk the service into a
  // longer-lived session than configuration allows.
  const idleMinutes = Math.min(
    Math.max(1, input.idleTimeoutMinutes ?? configuredIdleMinutes),
    configuredIdleMinutes,
  );
  const absoluteExpiresAt = new Date(now.getTime() + absoluteTimeoutMs(config));
  const proposedIdle = new Date(now.getTime() + idleMinutes * MINUTE_MS);
  return {
    sessionId,
    clientLabel: describeClient(input.userAgent),
    idleExpiresAt:
      proposedIdle.getTime() > absoluteExpiresAt.getTime() ? absoluteExpiresAt : proposedIdle,
    absoluteExpiresAt,
  };
}

/** Production runner: a pooled client per transaction, released whatever happens. */
class DatabaseSessionRunner implements SessionTransactionRunner {
  constructor(private readonly database: DatabaseService) {}

  async run<T>(scope: RequestScope | null, work: (tx: Transaction) => Promise<T>): Promise<T> {
    const client = await this.database.connect();
    try {
      return await withTransaction(client, scope, work);
    } finally {
      client.release();
    }
  }
}

@Injectable()
export class SessionService {
  private readonly config: AppConfig;
  private readonly logger: Logger;
  private readonly runner: SessionTransactionRunner;
  private readonly now: () => Date;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    @Inject(DatabaseService) database: DatabaseService,
    @Optional() options: SessionServiceOptions = {},
  ) {
    this.config = config;
    this.logger = rootLogger.child({ component: 'session' });
    this.runner = options.runner ?? new DatabaseSessionRunner(database);
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Creates a session in its own transaction and returns its secrets exactly once.
   *
   * `work` runs inside that transaction, so an audit record of a session's creation
   * cannot be committed without the session itself (or vice versa).
   */
  async createSession(
    input: CreateSessionInput,
    work?: (tx: Transaction, created: CreatedSession) => Promise<void>,
  ): Promise<CreatedSession> {
    return await this.runner.run({ userId: input.userId, tenantId: null }, async (tx) =>
      this.createSessionIn(tx, input, work),
    );
  }

  /**
   * Creates a session on the caller's transaction.
   *
   * The scope is the owning user with no tenant: a session is a global row, and a
   * tenant-scoped session is a decision this service must not make.
   */
  async createSessionIn(
    tx: Transaction,
    input: CreateSessionInput,
    work?: (tx: Transaction, created: CreatedSession) => Promise<void>,
  ): Promise<CreatedSession> {
    const now = this.now();
    const plan = planSessionCreation(input, now, this.config);
    const secret = generateSecret();
    const csrf = generateSecret();

    await tx.query(
      `insert into auth_sessions
         (id, user_id, token_hash, csrf_secret_hash, auth_level, mfa_satisfied_at,
          created_at, last_seen_at, idle_expires_at, absolute_expires_at, client_label)
       values ($1, $2, $3, $4, $5, $6, $7, $7, $8, $9, $10)`,
      [
        plan.sessionId,
        input.userId,
        secret.hash,
        csrf.hash,
        input.authLevel,
        input.authLevel === 'mfa' ? now : null,
        now,
        plan.idleExpiresAt,
        plan.absoluteExpiresAt,
        plan.clientLabel,
      ],
    );

    const created: CreatedSession = {
      sessionId: plan.sessionId,
      secret: secret.secret,
      csrfSecret: csrf.secret,
      idleExpiresAt: plan.idleExpiresAt,
      absoluteExpiresAt: plan.absoluteExpiresAt,
    };
    if (work !== undefined) {
      await work(tx, created);
    }
    this.logger.debug({ sessionId: plan.sessionId, authLevel: input.authLevel }, 'Session created');
    return created;
  }

  /**
   * Validates a presented secret and slides the idle window forward.
   *
   * The renewal is a guarded `UPDATE` and its row count is trusted: a session revoked
   * between the read and the write reports zero rows, and the caller is refused. Without
   * that check a logout racing a request would still let the request through.
   */
  async validate(secret: string): Promise<SessionVerdict> {
    return await this.runner.run(null, async (tx) => this.validateIn(tx, secret));
  }

  /** Validation on the caller's transaction. Reads and renews, nothing else. */
  async validateIn(tx: Transaction, secret: string): Promise<SessionVerdict> {
    if (secret.trim() === '') {
      return { ok: false, reason: 'unknown' };
    }
    const tokenHash = hashSecret(secret);
    const now = this.now();

    const found = await tx.query<SessionRow>(SESSION_BY_TOKEN_SQL, [tokenHash]);
    const row = found.rows[0];
    if (row === undefined) {
      return { ok: false, reason: 'unknown' };
    }

    const evaluation = evaluateSession(row, now, this.config);
    if (!evaluation.ok) {
      return evaluation;
    }

    const renewed = await tx.query(RENEW_SQL, [tokenHash, now, evaluation.renewal.idleExpiresAt]);
    if ((renewed.rowCount ?? 0) === 0) {
      return { ok: false, reason: 'revoked' };
    }

    return { ok: true, session: evaluation.session, renewal: evaluation.renewal };
  }

  /**
   * Replaces a session's secret and CSRF secret.
   *
   * Used at every point where the privilege carried by the cookie changes: authentication
   * completing, MFA being satisfied, a password changing. A caller that is not holding the
   * currently valid secret cannot rotate — the `where` clause contains the old hash, so a
   * pre-rotation cookie can never extend a session it does not own.
   *
   * One consequence is worth stating because it is observable: after a rotation the old
   * secret matches no row at all, so a client still presenting it is refused as
   * `unknown` (reported as `UNAUTHENTICATED`) rather than as `revoked` (reported as
   * `SESSION_EXPIRED`). Both are 401s and the client drops the cookie either way; keeping a
   * separate `previous_token_hash` column to tell them apart would store a second usable
   * credential for no security benefit.
   */
  async rotate(sessionId: string, options: RotateOptions = {}): Promise<RotatedSession | null> {
    return await this.runner.run(null, async (tx) => this.rotateIn(tx, sessionId, options));
  }

  /** Rotation on the caller's transaction, so it can join a larger credential change. */
  async rotateIn(
    tx: Transaction,
    sessionId: string,
    options: RotateOptions = {},
  ): Promise<RotatedSession | null> {
    const now = this.now();
    const secret = generateSecret();
    const csrf = generateSecret();
    const expectedHash =
      options.expectedSecret === undefined ? null : hashSecret(options.expectedSecret);
    const plan = planSessionCreation({ userAgent: undefined }, now, this.config);

    const updated = await tx.query(ROTATE_SQL, [
      sessionId,
      secret.hash,
      csrf.hash,
      now,
      plan.idleExpiresAt,
      options.authLevel ?? null,
      expectedHash,
    ]);

    if ((updated.rowCount ?? 0) === 0) {
      // Revoked, rotated by someone else, or the caller's secret was stale. All three are
      // "this session is not yours any more".
      this.logger.debug({ sessionId }, 'Session rotation refused');
      return null;
    }

    return { sessionId, secret: secret.secret, csrfSecret: csrf.secret };
  }

  /** Revokes one session. Idempotent: revoking an already-revoked session is a no-op. */
  async revoke(sessionId: string, reason: string): Promise<boolean> {
    return await this.runner.run(null, async (tx) => this.revokeIn(tx, sessionId, reason));
  }

  /** Revocation on the caller's transaction. */
  async revokeIn(tx: Transaction, sessionId: string, reason: string): Promise<boolean> {
    const result = await tx.query(REVOKE_SQL, [sessionId, this.now(), reason]);
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Revokes every live session of one account.
   *
   * `exceptSessionId` keeps the caller's own session alive for a password change, which is
   * the one case where the caller is expected to keep working afterwards.
   */
  async revokeAllForUser(
    userId: string,
    reason: string,
    options: RevokeAllOptions = {},
  ): Promise<number> {
    return await this.runner.run({ userId, tenantId: null }, async (tx) =>
      this.revokeAllForUserIn(tx, userId, reason, options),
    );
  }

  /** Revoke-all on the caller's transaction. */
  async revokeAllForUserIn(
    tx: Transaction,
    userId: string,
    reason: string,
    options: RevokeAllOptions = {},
  ): Promise<number> {
    const result = await tx.query(REVOKE_ALL_SQL, [
      userId,
      options.exceptSessionId ?? null,
      this.now(),
      reason,
    ]);
    return result.rowCount ?? 0;
  }

  /**
   * Revokes a session only if it belongs to the caller.
   *
   * The ownership condition is part of the `where` clause rather than a preceding read:
   * a "check then update" pair would let a second request slip in between, and an id the
   * caller does not own simply matches no row.
   */
  async revokeOwnedBy(sessionId: string, userId: string, reason: string): Promise<boolean> {
    const result = await this.runner.run({ userId, tenantId: null }, async (tx) =>
      tx.query(REVOKE_OWNED_SQL, [sessionId, userId, this.now(), reason]),
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * The caller's live sessions for the security settings page.
   *
   * Only metadata: `token_hash` and `csrf_secret_hash` are never selected, so no path
   * exists by which a session list could leak a usable credential.
   */
  async listForUser(userId: string, currentSessionId?: string | null): Promise<SessionSummary[]> {
    const result = await this.runner.run({ userId, tenantId: null }, async (tx) =>
      tx.query<{
        id: string;
        created_at: Date;
        last_seen_at: Date;
        client_label: string | null;
      }>(LIST_SQL, [userId]),
    );

    return result.rows.map((row) => ({
      id: row.id,
      createdAt: row.created_at.toISOString(),
      lastSeenAt: row.last_seen_at.toISOString(),
      current:
        currentSessionId !== undefined && currentSessionId !== null
          ? row.id === currentSessionId
          : false,
      clientLabel: row.client_label,
    }));
  }
}
