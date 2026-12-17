import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  generateSecret as generateTotpSeed,
  generateURI as generateTotpUri,
  verifySync as verifyTotpSync,
} from 'otplib';
import type { Logger } from 'pino';
import type {
  CurrentUserResponse,
  LoginResponse,
  MfaEnrollmentResponse,
  SessionSummary,
} from '@saas/contracts';
import { AuditService } from '../audit/audit.service';
import { CacheService } from '../cache/cache.service';
import { ROOT_LOGGER } from '../common/logging/logging.module';
import { getRequestId } from '../common/logging/request-context';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { DatabaseService } from '../database/database.service';
import { withTransaction, type RequestScope, type Transaction } from '../database/transaction';
import { MailService, type MailOutcome } from '../mail/mail.service';
import {
  accountSuspended,
  dependencyUnavailable,
  emailUnverified,
  invalidCredentials,
  mailUnavailable,
  mfaInvalid,
  oneTimeTokenInvalid,
  rateLimited,
  sessionExpired,
  sessionNotFound,
  stepUpRequired,
} from './auth-errors';
import { MfaSecretService, type SealedSecret } from './mfa-secret.service';
import { PasswordService } from './password.service';
import { RateLimitService, type RateLimitBucket } from './rate-limit.service';
import type { AuthContext } from './request-context';
import {
  generateRecoveryCode,
  generateSecret,
  hashSecret,
  normaliseEmail,
  normaliseRecoveryCode,
} from './secret';
import { SessionService } from './session.service';

/**
 * The authentication flows.
 *
 * Everything here is written against three rules that are easy to lose in a refactor:
 *
 *  1. **No oracle.** Unknown account, wrong password, missing credential and a duplicate
 *     registration all produce the same public answer. The password is always hashed and
 *     always verified — against a dummy hash when no account matched — so the response time
 *     does not leak existence either (LOG-016, LOG-031).
 *  2. **Single use, enforced by the database.** Every one-time token is consumed with
 *     `update ... where consumed_at is null and ...` and the row count is the verdict, so two
 *     concurrent replays cannot both win. Recovery codes use the same pattern.
 *  3. **State changes are transactional and audited.** The audit row is written on the same
 *     transaction as the change; a rolled-back change leaves no record claiming it happened,
 *     and a committed change cannot be missing from the security log.
 *
 * Secrets are handed to the caller once (session + CSRF cookies, verification and reset
 * tokens only ever inside an email, TOTP seeds only in an enrolment response) and are
 * never logged.
 */

/** Per-request facts the flows need. Never includes anything that gets logged or stored. */
export interface AuthRequestContext {
  /** Client address, used only to key rate-limit buckets. */
  readonly ip: string;
  readonly userAgent: string | undefined;
  /** The session secret this request presented, if any, so login can supersede it. */
  readonly presentedSessionSecret: string | null;
}

/** A freshly minted session cookie pair. Hands these to `cookies.ts`, never to JSON. */
export interface IssuedSessionCookies {
  readonly secret: string;
  readonly csrfSecret: string;
}

export interface LoginResult {
  readonly response: LoginResponse;
  /**
   * The session that was just created.
   *
   * Always present, including on the `mfa_required` path: the challenge session is a real
   * session that the client must present to finish the second factor.
   */
  readonly cookies: IssuedSessionCookies;
}

export interface MfaLoginResult {
  readonly response: LoginResponse;
  readonly cookies: IssuedSessionCookies;
}

export interface RecoveryCodesResult {
  readonly recoveryCodes: readonly string[];
}

export interface RegistrationInput {
  readonly email: string;
  readonly password: string;
  readonly displayName?: string | undefined;
}

export interface LoginInput {
  readonly email: string;
  readonly password: string;
}

export interface StepUpInput {
  /** The account password, when the client has one. */
  readonly password?: string | undefined;
  /** A current authenticator code, as an alternative to the password. */
  readonly code?: string | undefined;
}

/** One hour is long enough for a real reset and short enough to bound a stolen mailbox. */
const RESET_TOKEN_MINUTES = 60;

/** A verification link may be opened from a phone days later; 24 hours is the accepted norm. */
const VERIFICATION_TOKEN_MINUTES = 60 * 24;

/**
 * Lifetime of the pre-MFA challenge session.
 *
 * Short by design: it is a session that has proved one factor and nothing more, so it must
 * not outlive the minute or two the user needs to open their authenticator.
 */
const MFA_CHALLENGE_IDLE_MINUTES = 10;

/** How long an unconfirmed enrolment seed is kept before the user must start again. */
const MFA_PENDING_SEED_TTL_SECONDS = 600;

/** Number of recovery codes minted per enrolment. */
const RECOVERY_CODE_COUNT = 10;

/**
 * Accepted TOTP clock drift, in seconds. One step either way, which is what RFC 6238 §5.2
 * recommends; a wider window multiplies the guesses a stolen code space allows.
 */
const TOTP_EPOCH_TOLERANCE_SECONDS = 30;

/**
 * Logical Redis key for an in-flight enrolment.
 *
 * The cache client already applies `REDIS_KEY_PREFIX`, so the physical key is
 * `<prefix>auth:mfa-pending:<userId>`.
 */
const MFA_PENDING_KEY_PREFIX = 'auth:mfa-pending:';

const TOTP_CODE_PATTERN = /^\d{6}$/u;

/** The account columns a flow needs. Never includes anything the client may not see. */
interface AccountRow {
  readonly id: string;
  readonly email_normalized: string;
  readonly email_display: string;
  readonly password_hash: string | null;
  readonly status: string;
  readonly email_verified_at: Date | null;
  readonly display_name: string | null;
  readonly created_at: Date;
  readonly mfa_enabled: boolean;
}

interface MfaMaterialRow {
  readonly mfa_enabled: boolean;
  readonly totp_secret_ciphertext: Buffer | null;
  readonly totp_secret_nonce: Buffer | null;
  readonly totp_secret_auth_tag: Buffer | null;
  readonly totp_secret_key_id: string | null;
}

/** A row of a one-time token table. All three share this shape. */
interface OneTimeTokenRow {
  readonly user_id: string;
  readonly expires_at: Date;
  readonly consumed_at: Date | null;
  readonly superseded_at: Date | null;
}

interface MembershipRow {
  readonly tenant_id: string;
  readonly name: string;
  readonly slug: string;
  readonly role_id: string;
  readonly status: string;
}

const ACCOUNT_BY_EMAIL_SQL = `
select u.id,
       u.email_normalized,
       u.email_display,
       u.password_hash,
       u.status,
       u.email_verified_at,
       u.display_name,
       u.created_at,
       coalesce(s.mfa_enabled, false) as mfa_enabled
  from users u
  left join user_security s on s.user_id = u.id
 where u.email_normalized = $1
`;

const ACCOUNT_BY_ID_SQL = `
select u.id,
       u.email_normalized,
       u.email_display,
       u.password_hash,
       u.status,
       u.email_verified_at,
       u.display_name,
       u.created_at,
       coalesce(s.mfa_enabled, false) as mfa_enabled
  from users u
  left join user_security s on s.user_id = u.id
 where u.id = $1
`;

const MFA_MATERIAL_SQL = `
select mfa_enabled,
       totp_secret_ciphertext,
       totp_secret_nonce,
       totp_secret_auth_tag,
       totp_secret_key_id
  from user_security
 where user_id = $1
`;

/**
 * The caller's own memberships, read with no tenant context.
 *
 * RLS is what makes this safe: `tenant_memberships` and `tenants` both expose a row to the
 * user it belongs to even without a tenant set, which is precisely the visibility needed to
 * render "which tenants may I enter". No other tenant's rows appear.
 */
const MEMBERSHIPS_SQL = `
select m.tenant_id, t.name, t.slug, m.role_id, m.status
  from tenant_memberships m
  join tenants t on t.id = m.tenant_id
 where m.user_id = $1
   and m.status in ('active', 'suspended')
 order by t.name
`;

/** A sealed TOTP seed as it is held in the cache between "begin" and "confirm". */
interface PendingSeedRecord {
  readonly v: 1;
  readonly keyId: string;
  readonly ciphertext: string;
  readonly nonce: string;
  readonly authTag: string;
}

type AccountStatus = CurrentUserResponse['user']['status'];

/**
 * Narrows the stored status onto the public union.
 *
 * Anything unrecognised becomes `suspended`: an unreadable status must never be reported as
 * `active`, because the client branches on this value.
 */
function toAccountStatus(raw: string): AccountStatus {
  switch (raw) {
    case 'pending_verification':
    case 'active':
    case 'suspended':
    case 'deletion_pending':
      return raw;
    default:
      return 'suspended';
  }
}

function toPublicUser(account: AccountRow): LoginResponse['user'] {
  return {
    id: account.id,
    email: account.email_display,
    displayName: account.display_name,
    emailVerified: account.email_verified_at !== null,
    mfaEnabled: account.mfa_enabled,
  };
}

/** Maps a stored MFA record onto the sealed-secret shape the cipher expects. */
function sealedFromRow(row: MfaMaterialRow): Partial<SealedSecret> {
  return {
    ciphertext: row.totp_secret_ciphertext ?? undefined,
    nonce: row.totp_secret_nonce ?? undefined,
    authTag: row.totp_secret_auth_tag ?? undefined,
    keyId: row.totp_secret_key_id ?? undefined,
  };
}

/** Collapses a mail outcome onto the audit reason vocabulary. Never includes a recipient. */
function mailFailureReason(outcome: MailOutcome): string {
  return outcome.status === 'delivered' ? 'delivered' : `${outcome.status}_${outcome.reason}`;
}

@Injectable()
export class AuthService {
  private readonly logger: Logger;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(ROOT_LOGGER) rootLogger: Logger,
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(PasswordService) private readonly passwords: PasswordService,
    @Inject(MfaSecretService) private readonly mfaSecrets: MfaSecretService,
    @Inject(MailService) private readonly mail: MailService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(CacheService) private readonly cache: CacheService,
  ) {
    this.logger = rootLogger.child({ component: 'auth' });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Registration and email verification
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Registers an account.
   *
   * Returns nothing: the controller answers with one fixed body whether or not the address
   * was free, so registration cannot be used to enumerate accounts. A duplicate attempt is
   * recorded against the *existing* account so its owner can see the attempt — that is the
   * one place a stranger's action is attributed to a victim, and it is invisible to the
   * stranger.
   */
  async register(input: RegistrationInput, context: AuthRequestContext): Promise<void> {
    const email = normaliseEmail(input.email);
    const emailDisplay = input.email.trim();

    await this.enforceRateLimit(
      this.rateLimits.sensitiveBucket('registration', email, context.ip),
      'auth.register',
      null,
    );

    // Hashed before the insert is attempted, and therefore also on the duplicate path: an
    // early "already registered" answer would be measurably faster.
    const passwordHash = await this.passwords.hash(input.password);

    const userId = randomUUID();
    const tokenId = randomUUID();
    const verification = generateSecret();
    const expiresAt = new Date(Date.now() + VERIFICATION_TOKEN_MINUTES * 60_000);
    const now = new Date();

    const created = await this.runScoped({ userId, tenantId: null }, async (tx) => {
      const inserted = await tx.query(
        `insert into users
           (id, email_normalized, email_display, password_hash, password_algorithm,
            display_name, status)
         values ($1, $2, $3, $4, $5, $6, 'pending_verification')
         on conflict (email_normalized) do nothing`,
        [
          userId,
          email,
          emailDisplay,
          passwordHash,
          PasswordService.ALGORITHM_NAME,
          input.displayName ?? null,
        ],
      );

      if ((inserted.rowCount ?? 0) === 0) {
        const existing = await tx.query<{ id: string }>(
          'select id from users where email_normalized = $1',
          [email],
        );
        await this.audit.record(tx, {
          action: 'auth.register.duplicate',
          outcome: 'denied',
          actorId: existing.rows[0]?.id ?? null,
          targetType: 'account',
          reason: 'email_already_registered',
          requestId: getRequestId() ?? null,
        });
        return false;
      }

      // A security row exists from the start so a later password change or MFA enrolment has
      // somewhere to write; its MFA columns stay null until enrolment is confirmed.
      await tx.query(
        `insert into user_security (user_id, password_changed_at) values ($1, $2)
         on conflict (user_id) do nothing`,
        [userId, now],
      );
      await tx.query(
        `insert into email_verification_tokens (id, user_id, token_hash, expires_at)
         values ($1, $2, $3, $4)`,
        [tokenId, userId, verification.hash, expiresAt],
      );
      await this.audit.record(tx, {
        action: 'auth.register',
        outcome: 'success',
        actorId: userId,
        targetType: 'account',
        targetId: userId,
        requestId: getRequestId() ?? null,
      });
      return true;
    });

    if (!created) {
      // Same public answer as a fresh registration; no mail is sent, so a stranger cannot
      // trigger a message to an address they do not control.
      return;
    }

    const outcome = await this.mail.sendVerificationEmail({
      to: emailDisplay,
      displayName: input.displayName ?? emailDisplay,
      link: this.emailLink('/verify-email', verification.secret),
      expiresInMinutes: VERIFICATION_TOKEN_MINUTES,
    });
    if (outcome.status !== 'delivered') {
      await this.auditDetached({
        action: 'auth.register.mail_unavailable',
        outcome: 'failure',
        actorId: userId,
        reason: mailFailureReason(outcome),
      });
      throw mailUnavailable();
    }

    this.logger.info({ userId }, 'Registration completed; verification mail dispatched');
  }

  /**
   * Issues a fresh verification token, superseding any outstanding one.
   *
   * Answers generically for an unknown address and for an already verified one: both are
   * states the caller must not be able to distinguish from "mail is on its way".
   */
  async requestEmailVerification(emailInput: string, context: AuthRequestContext): Promise<void> {
    const email = normaliseEmail(emailInput);
    await this.enforceRateLimit(
      this.rateLimits.sensitiveBucket('email-verification', email, context.ip),
      'auth.email.verification_requested',
      null,
    );

    const account = await this.findAccountByEmail(email);
    if (account === null || account.email_verified_at !== null) {
      await this.auditDetached({
        action: 'auth.email.verification_requested',
        outcome: account === null ? 'denied' : 'success',
        actorId: account?.id ?? null,
        reason: account === null ? 'unknown_account' : 'already_verified',
      });
      return;
    }

    const tokenId = randomUUID();
    const verification = generateSecret();
    const expiresAt = new Date(Date.now() + VERIFICATION_TOKEN_MINUTES * 60_000);
    const now = new Date();
    const accountId = account.id;

    await this.runScoped({ userId: accountId, tenantId: null }, async (tx) => {
      // Superseding inside the same transaction is what makes "the newest link works and the
      // previous one does not" a fact rather than a race.
      await tx.query(
        `update email_verification_tokens set superseded_at = $2
          where user_id = $1 and consumed_at is null and superseded_at is null`,
        [accountId, now],
      );
      await tx.query(
        `insert into email_verification_tokens (id, user_id, token_hash, expires_at)
         values ($1, $2, $3, $4)`,
        [tokenId, accountId, verification.hash, expiresAt],
      );
      await this.audit.record(tx, {
        action: 'auth.email.verification_requested',
        outcome: 'success',
        actorId: accountId,
        targetType: 'account',
        targetId: accountId,
        requestId: getRequestId() ?? null,
      });
    });

    const outcome = await this.mail.sendVerificationEmail({
      to: account.email_display,
      displayName: account.display_name ?? account.email_display,
      link: this.emailLink('/verify-email', verification.secret),
      expiresInMinutes: VERIFICATION_TOKEN_MINUTES,
    });
    if (outcome.status !== 'delivered') {
      await this.auditDetached({
        action: 'auth.email.verification_requested',
        outcome: 'failure',
        actorId: accountId,
        reason: mailFailureReason(outcome),
      });
      throw mailUnavailable();
    }
  }

  /**
   * Consumes a verification token and activates the account.
   *
   * The consumption is `update ... where consumed_at is null and superseded_at is null and
   * expires_at > now()`; the row count is the verdict, so a replay or a concurrent second
   * confirmation changes nothing and is reported as an invalid link.
   */
  async confirmEmailVerification(token: string): Promise<void> {
    const tokenHash = hashSecret(token);
    const now = new Date();

    const result = await this.runScoped(null, async (tx) => {
      const found = await tx.query<OneTimeTokenRow>(
        `select user_id, expires_at, consumed_at, superseded_at
           from email_verification_tokens where token_hash = $1`,
        [tokenHash],
      );
      const row = found.rows[0];
      if (row === undefined) {
        return { ok: false as const, reason: 'unknown', userId: null };
      }
      if (row.consumed_at !== null) {
        return { ok: false as const, reason: 'already_consumed', userId: row.user_id };
      }
      if (row.superseded_at !== null) {
        return { ok: false as const, reason: 'superseded', userId: row.user_id };
      }
      if (row.expires_at.getTime() <= now.getTime()) {
        return { ok: false as const, reason: 'expired', userId: row.user_id };
      }

      const consumed = await tx.query(
        `update email_verification_tokens set consumed_at = $2
          where token_hash = $1
            and consumed_at is null
            and superseded_at is null
            and expires_at > $2`,
        [tokenHash, now],
      );
      if ((consumed.rowCount ?? 0) !== 1) {
        return { ok: false as const, reason: 'already_consumed', userId: row.user_id };
      }

      await tx.query(
        // `status` only advances out of `pending_verification`. Writing `'active'`
        // unconditionally would let an ordinary verification link lift a suspension (or
        // cancel a deletion request) that an operator had deliberately applied — the link
        // proves the address, it says nothing about whether the account may be used.
        `update users
            set status = case when status = 'pending_verification' then 'active' else status end,
                email_verified_at = coalesce(email_verified_at, $2),
                updated_at = $2
          where id = $1`,
        [row.user_id, now],
      );
      await this.audit.record(tx, {
        action: 'auth.email.verified',
        outcome: 'success',
        actorId: row.user_id,
        targetType: 'account',
        targetId: row.user_id,
        requestId: getRequestId() ?? null,
      });
      return { ok: true as const, userId: row.user_id };
    });

    if (!result.ok) {
      await this.auditDetached({
        action: 'auth.email.verified',
        outcome: 'denied',
        actorId: result.userId,
        reason: result.reason,
      });
      throw oneTimeTokenInvalid('verification', result.reason);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Login and session lifecycle
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Password authentication.
   *
   * Order matters and is deliberate: rate limit, then credential verification, then account
   * state. State is only revealed to a caller who has already proved the password, so
   * `EMAIL_UNVERIFIED` and `ACCOUNT_SUSPENDED` cannot be used to discover which addresses
   * exist.
   *
   * Session fixation: any session the request presented is revoked before a new one is
   * created, and the post-login session is always a freshly minted row. A cookie planted
   * before login therefore never becomes authenticated.
   */
  async login(input: LoginInput, context: AuthRequestContext): Promise<LoginResult> {
    const email = normaliseEmail(input.email);
    const bucket = this.rateLimits.loginBucket(email, context.ip);
    await this.enforceRateLimit(bucket, 'auth.login', null);

    const account = await this.findAccountByEmail(email);
    if (account === null) {
      // Spend the same work as a real verification so timing does not answer the question
      // "does this address have an account?" (LOG-031).
      await this.passwords.verifyAgainstDummy(input.password);
      await this.auditDetached({
        action: 'auth.login',
        outcome: 'denied',
        actorId: null,
        reason: 'invalid_credentials',
      });
      throw invalidCredentials();
    }
    const accountId = account.id;

    if (account.password_hash === null) {
      await this.passwords.verifyAgainstDummy(input.password);
      await this.auditDetached({
        action: 'auth.login',
        outcome: 'denied',
        actorId: accountId,
        reason: 'no_local_credential',
      });
      throw invalidCredentials();
    }

    if (!(await this.passwords.verify(account.password_hash, input.password))) {
      await this.auditDetached({
        action: 'auth.login',
        outcome: 'denied',
        actorId: accountId,
        reason: 'invalid_credentials',
      });
      throw invalidCredentials();
    }

    if (this.passwords.needsRehash(account.password_hash)) {
      await this.rehashPassword(accountId, input.password);
    }

    if (account.status === 'suspended' || account.status === 'deletion_pending') {
      await this.auditDetached({
        action: 'auth.login',
        outcome: 'denied',
        actorId: accountId,
        reason: 'account_suspended',
      });
      throw accountSuspended();
    }

    if (account.status !== 'active' || account.email_verified_at === null) {
      await this.auditDetached({
        action: 'auth.login',
        outcome: 'denied',
        actorId: accountId,
        reason: 'email_unverified',
      });
      throw emailUnverified();
    }

    await this.revokeSupersededSession(context.presentedSessionSecret, accountId);

    if (account.mfa_enabled) {
      const challenge = await this.sessions.createSession(
        {
          userId: accountId,
          userAgent: context.userAgent,
          authLevel: 'primary',
          idleTimeoutMinutes: MFA_CHALLENGE_IDLE_MINUTES,
        },
        async (tx, session) => {
          await this.audit.record(tx, {
            action: 'auth.login.mfa_challenge',
            outcome: 'success',
            actorId: accountId,
            targetType: 'session',
            targetId: session.sessionId,
            requestId: getRequestId() ?? null,
            metadata: { authLevel: 'primary' },
          });
        },
      );

      return {
        response: { status: 'mfa_required', user: toPublicUser(account) },
        cookies: { secret: challenge.secret, csrfSecret: challenge.csrfSecret },
      };
    }

    const session = await this.createAuthenticatedSession(account, context);

    // The bucket is cleared only after success, so earlier typos do not punish an honest
    // user while a failed attempt still counts.
    await this.rateLimits.reset(bucket);

    return {
      response: { status: 'authenticated', user: toPublicUser(account) },
      cookies: { secret: session.secret, csrfSecret: session.csrfSecret },
    };
  }

  /** Ends the caller's session. Idempotent: a replayed logout is not an error. */
  async logout(auth: AuthContext): Promise<void> {
    await this.sessions.revoke(auth.sessionId, 'logout');
    await this.auditDetached({
      action: 'auth.logout',
      outcome: 'success',
      actorId: auth.userId,
      targetType: 'session',
      targetId: auth.sessionId,
    });
  }

  /**
   * Ends every session of the caller.
   *
   * The plain revoke-all path is used rather than "revoke all but mine": "sign out
   * everywhere" that leaves one session running would be a false promise.
   */
  async logoutAll(auth: AuthContext): Promise<number> {
    const revoked = await this.sessions.revokeAllForUser(auth.userId, 'logout_all');
    await this.auditDetached({
      action: 'auth.logout_all',
      outcome: 'success',
      actorId: auth.userId,
      targetType: 'account',
      targetId: auth.userId,
      metadata: { sessionsRevoked: revoked },
    });
    return revoked;
  }

  /** The authenticated caller, with the memberships RLS is willing to show them. */
  async describeCurrentUser(auth: AuthContext): Promise<CurrentUserResponse> {
    return await this.runScoped({ userId: auth.userId, tenantId: null }, async (tx) => {
      const account = await tx.query<AccountRow>(ACCOUNT_BY_ID_SQL, [auth.userId]);
      const row = account.rows[0];
      if (row === undefined) {
        // The session outlived the row: refuse rather than serve a partial identity.
        throw sessionExpired('user_missing');
      }
      const memberships = await tx.query<MembershipRow>(MEMBERSHIPS_SQL, [auth.userId]);
      const staff = await tx.query<{ role_id: string }>(
        `select role_id from platform_staff_memberships
          where user_id = $1 and status = 'active'`,
        [auth.userId],
      );

      return {
        user: {
          id: row.id,
          email: row.email_display,
          displayName: row.display_name,
          emailVerified: row.email_verified_at !== null,
          status: toAccountStatus(row.status),
          mfaEnabled: row.mfa_enabled,
          createdAt: row.created_at.toISOString(),
        },
        memberships: memberships.rows.map((membership) => ({
          tenantId: membership.tenant_id,
          tenantName: membership.name,
          tenantSlug: membership.slug,
          roleId: membership.role_id,
          status: membership.status === 'suspended' ? 'suspended' : 'active',
        })),
        platformRole: staff.rows[0]?.role_id ?? null,
      };
    });
  }

  /** The caller's live sessions. Metadata only — no hash and no secret is selected. */
  async listSessions(auth: AuthContext): Promise<SessionSummary[]> {
    return await this.sessions.listForUser(auth.userId, auth.sessionId);
  }

  /**
   * Revokes one of the caller's own sessions.
   *
   * A session id that belongs to someone else matches no row, so it is reported as absent
   * rather than "forbidden" — the difference would let an attacker probe for ids.
   */
  async revokeSession(auth: AuthContext, sessionId: string): Promise<void> {
    const revoked = await this.sessions.revokeOwnedBy(sessionId, auth.userId, 'revoked_by_user');
    await this.auditDetached({
      action: 'auth.session.revoked',
      outcome: revoked ? 'success' : 'denied',
      actorId: auth.userId,
      targetType: 'session',
      targetId: sessionId,
      reason: revoked ? null : 'not_found',
    });
    if (!revoked) {
      throw sessionNotFound();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Password reset and change
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Starts a password reset.
   *
   * Always the same public answer: an unknown address gets no mail and no different
   * response, so this endpoint cannot be used to discover which addresses have accounts.
   */
  async forgotPassword(emailInput: string, context: AuthRequestContext): Promise<void> {
    const email = normaliseEmail(emailInput);
    await this.enforceRateLimit(
      this.rateLimits.sensitiveBucket('password-forgot', email, context.ip),
      'auth.password.reset_requested',
      null,
    );

    const account = await this.findAccountByEmail(email);
    if (account === null) {
      await this.auditDetached({
        action: 'auth.password.reset_requested',
        outcome: 'denied',
        actorId: null,
        reason: 'unknown_account',
      });
      return;
    }
    const accountId = account.id;

    const tokenId = randomUUID();
    const reset = generateSecret();
    const expiresAt = new Date(Date.now() + RESET_TOKEN_MINUTES * 60_000);
    const now = new Date();

    await this.runScoped({ userId: accountId, tenantId: null }, async (tx) => {
      await tx.query(
        `update password_reset_tokens set superseded_at = $2
          where user_id = $1 and consumed_at is null and superseded_at is null`,
        [accountId, now],
      );
      await tx.query(
        `insert into password_reset_tokens (id, user_id, token_hash, expires_at)
         values ($1, $2, $3, $4)`,
        [tokenId, accountId, reset.hash, expiresAt],
      );
      await this.audit.record(tx, {
        action: 'auth.password.reset_requested',
        outcome: 'success',
        actorId: accountId,
        targetType: 'account',
        targetId: accountId,
        requestId: getRequestId() ?? null,
      });
    });

    const outcome = await this.mail.sendPasswordResetEmail({
      to: account.email_display,
      displayName: account.display_name ?? account.email_display,
      link: this.emailLink('/reset-password', reset.secret),
      expiresInMinutes: RESET_TOKEN_MINUTES,
    });
    if (outcome.status !== 'delivered') {
      await this.auditDetached({
        action: 'auth.password.reset_requested',
        outcome: 'failure',
        actorId: accountId,
        reason: mailFailureReason(outcome),
      });
      throw mailUnavailable();
    }
  }

  /**
   * Completes a password reset.
   *
   * Four things happen atomically: the token is consumed, the new hash is stored, every other
   * outstanding reset token is invalidated, and every session of the account is revoked.
   * Anything less would leave a window in which the old credentials still work.
   */
  async resetPassword(
    token: string,
    newPassword: string,
    context: AuthRequestContext,
  ): Promise<void> {
    await this.enforceRateLimit(
      this.rateLimits.sensitiveBucket('password-reset', hashSecret(token), context.ip),
      'auth.password.reset',
      null,
    );

    // Argon2 runs before the token is looked at, so the answer time does not depend on
    // whether the token was valid.
    const passwordHash = await this.passwords.hash(newPassword);
    const tokenHash = hashSecret(token);
    const now = new Date();

    const result = await this.runScoped(null, async (tx) => {
      const found = await tx.query<OneTimeTokenRow>(
        `select user_id, expires_at, consumed_at, superseded_at
           from password_reset_tokens where token_hash = $1`,
        [tokenHash],
      );
      const row = found.rows[0];
      if (row === undefined) {
        return { ok: false as const, reason: 'unknown', userId: null };
      }
      if (row.consumed_at !== null) {
        return { ok: false as const, reason: 'already_consumed', userId: row.user_id };
      }
      if (row.superseded_at !== null) {
        return { ok: false as const, reason: 'superseded', userId: row.user_id };
      }
      if (row.expires_at.getTime() <= now.getTime()) {
        return { ok: false as const, reason: 'expired', userId: row.user_id };
      }

      const consumed = await tx.query(
        `update password_reset_tokens set consumed_at = $2
          where token_hash = $1
            and consumed_at is null
            and superseded_at is null
            and expires_at > $2`,
        [tokenHash, now],
      );
      if ((consumed.rowCount ?? 0) !== 1) {
        return { ok: false as const, reason: 'already_consumed', userId: row.user_id };
      }

      await tx.query(
        `update password_reset_tokens set superseded_at = $2
          where user_id = $1 and consumed_at is null and superseded_at is null`,
        [row.user_id, now],
      );
      await tx.query(
        `update users
            set password_hash = $2, password_algorithm = $3, updated_at = $4
          where id = $1`,
        [row.user_id, passwordHash, PasswordService.ALGORITHM_NAME, now],
      );
      await tx.query(
        `insert into user_security (user_id, password_changed_at) values ($1, $2)
         on conflict (user_id) do update
           set password_changed_at = excluded.password_changed_at, updated_at = excluded.updated_at`,
        [row.user_id, now],
      );
      const revoked = await this.sessions.revokeAllForUserIn(tx, row.user_id, 'password_reset');
      await this.audit.record(tx, {
        action: 'auth.password.reset',
        outcome: 'success',
        actorId: row.user_id,
        targetType: 'account',
        targetId: row.user_id,
        requestId: getRequestId() ?? null,
        metadata: { sessionsRevoked: revoked },
      });
      return { ok: true as const, userId: row.user_id };
    });

    if (!result.ok) {
      await this.auditDetached({
        action: 'auth.password.reset',
        outcome: 'denied',
        actorId: result.userId,
        reason: result.reason,
      });
      throw oneTimeTokenInvalid('reset', result.reason);
    }
  }

  /**
   * Changes the caller's password.
   *
   * Requires the current password — a stolen session alone must not be enough to take the
   * account over. Every other session is revoked and the caller's own session is rotated, so
   * anyone holding a copy of the old cookie is locked out immediately.
   */
  async changePassword(
    auth: AuthContext,
    input: { readonly currentPassword: string; readonly newPassword: string },
    context: AuthRequestContext,
  ): Promise<IssuedSessionCookies> {
    await this.enforceRateLimit(
      this.rateLimits.sensitiveBucket('password-change', auth.userId, context.ip),
      'auth.password.changed',
      auth.userId,
    );

    const account = await this.findAccountById(auth.userId);
    if (account === null) {
      throw sessionExpired('user_missing');
    }
    if (account.password_hash === null) {
      await this.auditDetached({
        action: 'auth.password.changed',
        outcome: 'denied',
        actorId: auth.userId,
        reason: 'no_local_credential',
      });
      throw invalidCredentials();
    }
    if (!(await this.passwords.verify(account.password_hash, input.currentPassword))) {
      await this.auditDetached({
        action: 'auth.password.changed',
        outcome: 'denied',
        actorId: auth.userId,
        reason: 'current_password_invalid',
      });
      throw invalidCredentials();
    }

    const passwordHash = await this.passwords.hash(input.newPassword);
    const now = new Date();

    const rotated = await this.runScoped({ userId: auth.userId, tenantId: null }, async (tx) => {
      await tx.query(
        `update users
            set password_hash = $2, password_algorithm = $3, updated_at = $4
          where id = $1`,
        [auth.userId, passwordHash, PasswordService.ALGORITHM_NAME, now],
      );
      await tx.query(
        `insert into user_security (user_id, password_changed_at) values ($1, $2)
         on conflict (user_id) do update
           set password_changed_at = excluded.password_changed_at, updated_at = excluded.updated_at`,
        [auth.userId, now],
      );
      const revoked = await this.sessions.revokeAllForUserIn(tx, auth.userId, 'password_change', {
        exceptSessionId: auth.sessionId,
      });
      const rebuilt = await this.sessions.rotateIn(tx, auth.sessionId, { authLevel: 'mfa' });
      await this.audit.record(tx, {
        action: 'auth.password.changed',
        outcome: 'success',
        actorId: auth.userId,
        targetType: 'account',
        targetId: auth.userId,
        requestId: getRequestId() ?? null,
        metadata: { sessionsRevoked: revoked },
      });
      return rebuilt;
    });

    if (rotated === null) {
      // The caller's session vanished mid-change; the password did change, but this request
      // can no longer be trusted to carry on.
      throw sessionExpired('session_unusable');
    }
    return { secret: rotated.secret, csrfSecret: rotated.csrfSecret };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // MFA
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Begins TOTP enrolment.
   *
   * The seed is generated here, sealed with AES-256-GCM and parked in the cache for a few
   * minutes. It deliberately does *not* go into `user_security` yet: the table's
   * `user_security_mfa_material_consistent` constraint forbids storing seed material while
   * `mfa_enabled` is false, which is exactly what stops a half-finished enrolment from
   * granting access. The plaintext seed is returned once, to the authenticated owner, and is
   * never logged or persisted anywhere in the clear.
   *
   * Re-enrolment is refused while MFA is already on: replacing a working second factor must
   * go through `disableMfa`, which demands a step-up proof. Otherwise a hijacked session
   * could quietly swap the victim's authenticator for one the attacker controls.
   */
  async beginMfaEnrollment(auth: AuthContext): Promise<MfaEnrollmentResponse> {
    const account = await this.findAccountById(auth.userId);
    if (account === null) {
      throw sessionExpired('user_missing');
    }
    if (account.mfa_enabled) {
      await this.auditDetached({
        action: 'auth.mfa.enrollment_started',
        outcome: 'denied',
        actorId: auth.userId,
        reason: 'already_enrolled',
      });
      throw mfaInvalid('already_enrolled');
    }

    const seed = generateTotpSeed();
    const sealed = this.mfaSecrets.seal(seed);
    await this.storePendingSeed(auth.userId, sealed);

    await this.auditDetached({
      action: 'auth.mfa.enrollment_started',
      outcome: 'success',
      actorId: auth.userId,
      targetType: 'account',
      targetId: auth.userId,
    });

    return {
      otpauthUri: generateTotpUri({
        strategy: 'totp',
        issuer: this.config.auth.totpIssuer,
        label: account.email_normalized,
        secret: seed,
      }),
      manualEntryKey: seed,
      // Codes are minted when the enrolment is confirmed and the seed is proven, never
      // before: an unconfirmed enrolment must not leave unused credentials lying around.
      recoveryCodes: [],
    };
  }

  /**
   * Confirms enrolment with a valid TOTP code and issues recovery codes once.
   *
   * Activation and code minting are one transaction: an account can never end up MFA-enabled
   * with no recovery path, nor with two live sets of codes.
   */
  async confirmMfaEnrollment(
    auth: AuthContext,
    code: string,
    context: AuthRequestContext,
  ): Promise<RecoveryCodesResult> {
    await this.enforceRateLimit(
      this.rateLimits.sensitiveBucket('mfa-enrollment', auth.userId, context.ip),
      'auth.mfa.enrolled',
      auth.userId,
    );

    const sealed = await this.readPendingSeed(auth.userId);
    if (sealed === null) {
      await this.auditDetached({
        action: 'auth.mfa.enrolled',
        outcome: 'denied',
        actorId: auth.userId,
        reason: 'no_pending_enrolment',
      });
      throw mfaInvalid('no_pending_enrolment');
    }
    const seed = this.openSealed(sealed);
    if (seed === null || !this.verifyTotp(seed, code)) {
      await this.auditDetached({
        action: 'auth.mfa.enrolled',
        outcome: 'denied',
        actorId: auth.userId,
        reason: 'code_invalid',
      });
      throw mfaInvalid('code_invalid');
    }

    const codes = this.mintRecoveryCodes();
    const now = new Date();

    await this.runScoped({ userId: auth.userId, tenantId: null }, async (tx) => {
      await tx.query(
        `insert into user_security
           (user_id, mfa_enabled, mfa_confirmed_at, totp_secret_ciphertext,
            totp_secret_nonce, totp_secret_auth_tag, totp_secret_key_id, updated_at)
         values ($1, true, $2, $3, $4, $5, $6, $2)
         on conflict (user_id) do update
           set mfa_enabled = true,
               mfa_confirmed_at = excluded.mfa_confirmed_at,
               totp_secret_ciphertext = excluded.totp_secret_ciphertext,
               totp_secret_nonce = excluded.totp_secret_nonce,
               totp_secret_auth_tag = excluded.totp_secret_auth_tag,
               totp_secret_key_id = excluded.totp_secret_key_id,
               updated_at = excluded.updated_at`,
        [auth.userId, now, sealed.ciphertext, sealed.nonce, sealed.authTag, sealed.keyId],
      );
      // Any previous code set dies with this statement; recovery codes are minted once.
      await tx.query(
        `update mfa_recovery_codes set consumed_at = $2
          where user_id = $1 and consumed_at is null`,
        [auth.userId, now],
      );
      for (const minted of codes) {
        await tx.query(
          `insert into mfa_recovery_codes (id, user_id, code_hash) values ($1, $2, $3)`,
          [randomUUID(), auth.userId, minted.hash],
        );
      }
      await this.audit.record(tx, {
        action: 'auth.mfa.enrolled',
        outcome: 'success',
        actorId: auth.userId,
        targetType: 'account',
        targetId: auth.userId,
        requestId: getRequestId() ?? null,
        metadata: { recoveryCodes: codes.length },
      });
    });

    await this.dropPendingSeed(auth.userId);
    // The proof succeeded, so the failure counter for this operation starts again at zero.
    await this.rateLimits.reset(
      this.rateLimits.sensitiveBucket('mfa-enrollment', auth.userId, context.ip),
    );
    return { recoveryCodes: codes.map((minted) => minted.secret) };
  }

  /**
   * Satisfies the MFA challenge on a primary session and upgrades it.
   *
   * Accepts a TOTP code or a recovery code. Both paths end in the same guarded session
   * rotation, so the cookie the client held before proving the second factor can no longer be
   * used: the rotation replaces `token_hash` and `auth_level` in one statement.
   */
  async verifyMfaChallenge(
    auth: AuthContext,
    code: string,
    context: AuthRequestContext,
  ): Promise<MfaLoginResult> {
    await this.enforceRateLimit(
      this.rateLimits.sensitiveBucket('mfa-verify', auth.userId, context.ip),
      'auth.mfa.verified',
      auth.userId,
    );

    const material = await this.loadMfaMaterial(auth.userId);
    if (material === null || !material.mfa_enabled) {
      await this.auditDetached({
        action: 'auth.mfa.verified',
        outcome: 'denied',
        actorId: auth.userId,
        reason: 'not_enrolled',
      });
      throw mfaInvalid('not_enrolled');
    }
    const seed = this.openSealed(sealedFromRow(material));
    const totpAccepted = seed !== null && this.verifyTotp(seed, code);

    const result = await this.runScoped({ userId: auth.userId, tenantId: null }, async (tx) => {
      const now = new Date();
      if (!totpAccepted) {
        // Consumed with a guarded UPDATE: two concurrent requests presenting the same
        // recovery code cannot both succeed, because only one matches `consumed_at is null`.
        const consumed = await tx.query(
          `update mfa_recovery_codes set consumed_at = $2
            where code_hash = $1 and user_id = $3 and consumed_at is null`,
          [hashSecret(normaliseRecoveryCode(code)), now, auth.userId],
        );
        if ((consumed.rowCount ?? 0) !== 1) {
          return { ok: false as const, reason: 'code_invalid' };
        }
      }
      const rotated = await this.sessions.rotateIn(tx, auth.sessionId, { authLevel: 'mfa' });
      if (rotated === null) {
        return { ok: false as const, reason: 'session_unusable' };
      }
      await tx.query('update users set last_login_at = $2, updated_at = $2 where id = $1', [
        auth.userId,
        now,
      ]);
      await this.audit.record(tx, {
        action: 'auth.mfa.verified',
        outcome: 'success',
        actorId: auth.userId,
        targetType: 'session',
        targetId: auth.sessionId,
        requestId: getRequestId() ?? null,
        metadata: { method: totpAccepted ? 'totp' : 'recovery_code' },
      });
      await this.audit.record(tx, {
        action: 'auth.login',
        outcome: 'success',
        actorId: auth.userId,
        targetType: 'session',
        targetId: auth.sessionId,
        requestId: getRequestId() ?? null,
        metadata: { method: 'mfa' },
      });
      return { ok: true as const, rotated };
    });

    if (!result.ok) {
      await this.auditDetached({
        action: 'auth.mfa.verified',
        outcome: 'denied',
        actorId: auth.userId,
        reason: result.reason,
      });
      if (result.reason === 'session_unusable') {
        throw sessionExpired('rotated_elsewhere');
      }
      throw mfaInvalid(result.reason);
    }

    const account = await this.findAccountById(auth.userId);
    if (account === null) {
      throw sessionExpired('user_missing');
    }
    // A completed challenge clears the failure counter for both buckets: a user who just
    // proved the second factor should not be throttled by their own earlier typos, and an
    // attacker gains nothing because the code they guessed was correct.
    await this.rateLimits.reset(
      this.rateLimits.sensitiveBucket('mfa-verify', auth.userId, context.ip),
    );
    await this.rateLimits.reset(this.rateLimits.loginBucket(account.email_normalized, context.ip));

    return {
      response: { status: 'authenticated', user: toPublicUser(account) },
      cookies: { secret: result.rotated.secret, csrfSecret: result.rotated.csrfSecret },
    };
  }

  /** Turns MFA off. Requires a step-up proof, because turning it off is the weakest link. */
  async disableMfa(
    auth: AuthContext,
    input: StepUpInput,
    context: AuthRequestContext,
  ): Promise<void> {
    await this.requireStepUp(auth, input, 'mfa-disable', 'auth.mfa.disabled', context);
    const now = new Date();

    await this.runScoped({ userId: auth.userId, tenantId: null }, async (tx) => {
      // Clearing every seed column in the same statement keeps the table's consistency
      // constraint satisfied: MFA-off and leftover ciphertext may never coexist.
      await tx.query(
        `update user_security
            set mfa_enabled = false,
                mfa_confirmed_at = null,
                totp_secret_ciphertext = null,
                totp_secret_nonce = null,
                totp_secret_auth_tag = null,
                totp_secret_key_id = null,
                updated_at = $2
          where user_id = $1`,
        [auth.userId, now],
      );
      await tx.query(
        `update mfa_recovery_codes set consumed_at = $2
          where user_id = $1 and consumed_at is null`,
        [auth.userId, now],
      );
      await this.audit.record(tx, {
        action: 'auth.mfa.disabled',
        outcome: 'success',
        actorId: auth.userId,
        targetType: 'account',
        targetId: auth.userId,
        requestId: getRequestId() ?? null,
      });
    });
  }

  /** Replaces the recovery-code set, invalidating every previous code. */
  async regenerateRecoveryCodes(
    auth: AuthContext,
    input: StepUpInput,
    context: AuthRequestContext,
  ): Promise<RecoveryCodesResult> {
    await this.requireStepUp(
      auth,
      input,
      'mfa-recovery-codes',
      'auth.mfa.recovery_codes_regenerated',
      context,
    );

    const material = await this.loadMfaMaterial(auth.userId);
    if (material === null || !material.mfa_enabled) {
      throw mfaInvalid('not_enrolled');
    }

    const codes = this.mintRecoveryCodes();
    const now = new Date();

    await this.runScoped({ userId: auth.userId, tenantId: null }, async (tx) => {
      await tx.query(
        `update mfa_recovery_codes set consumed_at = $2
          where user_id = $1 and consumed_at is null`,
        [auth.userId, now],
      );
      for (const minted of codes) {
        await tx.query(
          `insert into mfa_recovery_codes (id, user_id, code_hash) values ($1, $2, $3)`,
          [randomUUID(), auth.userId, minted.hash],
        );
      }
      await this.audit.record(tx, {
        action: 'auth.mfa.recovery_codes_regenerated',
        outcome: 'success',
        actorId: auth.userId,
        targetType: 'account',
        targetId: auth.userId,
        requestId: getRequestId() ?? null,
        metadata: { recoveryCodes: codes.length },
      });
    });

    return { recoveryCodes: codes.map((minted) => minted.secret) };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Internals
  // ─────────────────────────────────────────────────────────────────────────────

  /** Runs scoped work in a transaction on its own pooled client. */
  private async runScoped<T>(
    scope: RequestScope | null,
    work: (tx: Transaction) => Promise<T>,
  ): Promise<T> {
    const client = await this.database.connect();
    try {
      return await withTransaction(client, scope, work);
    } finally {
      client.release();
    }
  }

  private async findAccountByEmail(email: string): Promise<AccountRow | null> {
    return await this.runScoped(null, async (tx) => {
      const result = await tx.query<AccountRow>(ACCOUNT_BY_EMAIL_SQL, [email]);
      return result.rows[0] ?? null;
    });
  }

  private async findAccountById(userId: string): Promise<AccountRow | null> {
    return await this.runScoped({ userId, tenantId: null }, async (tx) => {
      const result = await tx.query<AccountRow>(ACCOUNT_BY_ID_SQL, [userId]);
      return result.rows[0] ?? null;
    });
  }

  private async loadMfaMaterial(userId: string): Promise<MfaMaterialRow | null> {
    return await this.runScoped({ userId, tenantId: null }, async (tx) => {
      const result = await tx.query<MfaMaterialRow>(MFA_MATERIAL_SQL, [userId]);
      return result.rows[0] ?? null;
    });
  }

  /** Re-hashes a password whose stored parameters have fallen below the baseline. */
  private async rehashPassword(userId: string, password: string): Promise<void> {
    const rehashed = await this.passwords.hash(password);
    const now = new Date();
    await this.runScoped({ userId, tenantId: null }, async (tx) => {
      await tx.query(
        `update users set password_hash = $2, password_algorithm = $3, updated_at = $4
          where id = $1`,
        [userId, rehashed, PasswordService.ALGORITHM_NAME, now],
      );
      await this.audit.record(tx, {
        action: 'auth.password.rehashed',
        outcome: 'success',
        actorId: userId,
        targetType: 'account',
        targetId: userId,
        requestId: getRequestId() ?? null,
      });
    });
  }

  /**
   * Destroys a session the request presented before login creates a new one.
   *
   * Only a session that belongs to the account being signed in is touched: presenting a
   * stolen cookie must not let anyone end a session that is not part of their own login.
   */
  private async revokeSupersededSession(
    presentedSecret: string | null,
    userId: string,
  ): Promise<void> {
    if (presentedSecret === null) {
      return;
    }
    const verdict = await this.sessions.validate(presentedSecret);
    if (!verdict.ok || verdict.session.userId !== userId) {
      return;
    }
    await this.sessions.revoke(verdict.session.sessionId, 'superseded_by_login');
    await this.auditDetached({
      action: 'auth.session.rotated',
      outcome: 'success',
      actorId: userId,
      targetType: 'session',
      targetId: verdict.session.sessionId,
      reason: 'superseded_by_login',
    });
  }

  /** Mints a fully authenticated session for an account, with its audit record. */
  private async createAuthenticatedSession(
    account: AccountRow,
    context: AuthRequestContext,
  ): Promise<IssuedSessionCookies> {
    const now = new Date();
    const created = await this.sessions.createSession(
      { userId: account.id, userAgent: context.userAgent, authLevel: 'mfa' },
      async (tx, session) => {
        await tx.query('update users set last_login_at = $2, updated_at = $2 where id = $1', [
          account.id,
          now,
        ]);
        await this.audit.record(tx, {
          action: 'auth.login',
          outcome: 'success',
          actorId: account.id,
          targetType: 'session',
          targetId: session.sessionId,
          requestId: getRequestId() ?? null,
          metadata: { method: 'password' },
        });
      },
    );
    return { secret: created.secret, csrfSecret: created.csrfSecret };
  }

  /** Refuses the request when the bucket is spent. Fails closed when the store is down. */
  private async enforceRateLimit(
    bucket: RateLimitBucket,
    action: string,
    actorId: string | null,
  ): Promise<void> {
    const decision = await this.rateLimits.consume(bucket);
    if (decision.allowed) {
      return;
    }
    await this.auditDetached({
      action,
      outcome: 'denied',
      actorId,
      reason: decision.basis === 'store_unavailable' ? 'rate_limit_unavailable' : 'rate_limited',
    });
    throw rateLimited(decision.retryAfterSeconds);
  }

  /**
   * Requires proof of identity beyond the session itself.
   *
   * The password is the primary proof; a TOTP code is accepted as an alternative for a client
   * that has one. Recovery codes are deliberately *not* accepted here: spending one during a
   * failed step-up would silently reduce the account's recovery options.
   */
  /**
   * Proves the caller re-authenticated recently, for a sensitive route outside this module.
   *
   * `requireStepUp` holds the implementation; this is the door other modules knock on. It takes
   * the same proof (password, or a current authenticator code), applies the same rate-limit
   * bucket and audits the same refusals, so a route that needs step-up gains nothing by living
   * outside `AuthModule`.
   */
  async assertStepUpProof(
    auth: AuthContext,
    input: StepUpInput,
    operation: string,
    action: string,
    ip: string,
  ): Promise<void> {
    // `requireStepUp` reads only the address: it keys the failure counter on it. The other
    // request-context fields describe the session, which this path does not consult, so naming
    // them would suggest a dependency that does not exist.
    await this.requireStepUp(auth, input, operation, action, {
      ip,
      userAgent: undefined,
      presentedSessionSecret: null,
    });
  }

  private async requireStepUp(
    auth: AuthContext,
    input: StepUpInput,
    operation: string,
    action: string,
    context: AuthRequestContext,
  ): Promise<void> {
    const bucket = this.rateLimits.sensitiveBucket(operation, auth.userId, context.ip);
    await this.enforceRateLimit(bucket, action, auth.userId);

    const account = await this.findAccountById(auth.userId);
    if (account === null) {
      throw sessionExpired('user_missing');
    }
    if (
      input.password !== undefined &&
      account.password_hash !== null &&
      (await this.passwords.verify(account.password_hash, input.password))
    ) {
      // A successful proof clears the counter: it counts failures, so an honest user is
      // never throttled by their own earlier typos.
      await this.rateLimits.reset(bucket);
      return;
    }

    if (input.code !== undefined) {
      const material = await this.loadMfaMaterial(auth.userId);
      const seed = material === null ? null : this.openSealed(sealedFromRow(material));
      if (seed !== null && this.verifyTotp(seed, input.code)) {
        await this.rateLimits.reset(bucket);
        return;
      }
    }

    await this.auditDetached({
      action,
      outcome: 'denied',
      actorId: auth.userId,
      reason: 'step_up_failed',
    });
    throw stepUpRequired('step_up_failed');
  }

  /**
   * Verifies a TOTP code against a plaintext seed.
   *
   * Never throws: a malformed token, an unsupported parameter or a corrupt seed is a refusal,
   * not a 500. The tolerance is one step either way.
   */
  private verifyTotp(seed: string, token: string): boolean {
    if (!TOTP_CODE_PATTERN.test(token)) {
      return false;
    }
    try {
      return verifyTotpSync({
        secret: seed,
        token,
        epochTolerance: TOTP_EPOCH_TOLERANCE_SECONDS,
      }).valid;
    } catch {
      return false;
    }
  }

  /**
   * Opens a sealed seed, mapping every failure onto "cannot validate".
   *
   * A damaged record must never be read as "no MFA configured": that would downgrade an
   * account silently. The caller refuses instead.
   */
  private openSealed(sealed: Partial<SealedSecret>): string | null {
    try {
      return this.mfaSecrets.open(sealed);
    } catch (error) {
      this.logger.error(
        { err: error instanceof Error ? error.name : 'unknown' },
        'Sealed TOTP seed could not be opened; refusing the MFA attempt',
      );
      return null;
    }
  }

  private mintRecoveryCodes(): Array<{ secret: string; hash: string }> {
    return Array.from({ length: RECOVERY_CODE_COUNT }, () => generateRecoveryCode());
  }

  /** Sealed-seed store for a pending enrolment. Fails closed when the cache is unavailable. */
  private async storePendingSeed(userId: string, sealed: SealedSecret): Promise<void> {
    const client = await this.readyCache();
    const record: PendingSeedRecord = {
      v: 1,
      keyId: sealed.keyId,
      ciphertext: sealed.ciphertext.toString('base64'),
      nonce: sealed.nonce.toString('base64'),
      authTag: sealed.authTag.toString('base64'),
    };
    try {
      await client.setex(
        `${MFA_PENDING_KEY_PREFIX}${userId}`,
        MFA_PENDING_SEED_TTL_SECONDS,
        JSON.stringify(record),
      );
    } catch {
      throw dependencyUnavailable('cache');
    }
  }

  private async readPendingSeed(userId: string): Promise<SealedSecret | null> {
    const client = await this.readyCache();
    let raw: string | null;
    try {
      raw = await client.get(`${MFA_PENDING_KEY_PREFIX}${userId}`);
    } catch {
      throw dependencyUnavailable('cache');
    }
    if (raw === null) {
      return null;
    }
    try {
      const record = JSON.parse(raw) as Partial<PendingSeedRecord>;
      if (
        typeof record.ciphertext !== 'string' ||
        typeof record.nonce !== 'string' ||
        typeof record.authTag !== 'string' ||
        typeof record.keyId !== 'string'
      ) {
        return null;
      }
      return {
        ciphertext: Buffer.from(record.ciphertext, 'base64'),
        nonce: Buffer.from(record.nonce, 'base64'),
        authTag: Buffer.from(record.authTag, 'base64'),
        keyId: record.keyId,
      };
    } catch {
      // A record this process cannot parse is not a seed it may guess at.
      return null;
    }
  }

  private async dropPendingSeed(userId: string): Promise<void> {
    try {
      const client = await this.readyCache();
      await client.del(`${MFA_PENDING_KEY_PREFIX}${userId}`);
    } catch {
      // The record is TTL-bounded, so a failed cleanup expires on its own; failing the
      // (already committed) enrolment over it would be the worse outcome.
      this.logger.warn({ userId }, 'Pending MFA seed could not be dropped from the cache');
    }
  }

  /** The cache client, awaited to `ready`, or a fail-closed refusal. */
  private async readyCache(): Promise<CacheClientPort> {
    try {
      await this.cache.ready();
    } catch {
      throw dependencyUnavailable('cache');
    }
    const client = this.cache.getClient();
    if (client.status !== 'ready') {
      throw dependencyUnavailable('cache');
    }
    return client;
  }

  /** Builds an absolute link for a one-time token. The token is the only secret in it. */
  private emailLink(path: string, token: string): string {
    const base = this.config.auth.emailLinkBaseUrl.replace(/\/+$/u, '');
    return `${base}${path}?token=${encodeURIComponent(token)}`;
  }

  /** Records a refused or failed transition outside any transaction. */
  private async auditDetached(event: {
    readonly action: string;
    readonly outcome: 'success' | 'denied' | 'failure';
    readonly actorId: string | null;
    readonly targetType?: string;
    readonly targetId?: string;
    readonly reason?: string | null;
    readonly metadata?: Readonly<Record<string, unknown>>;
  }): Promise<void> {
    await this.audit.recordDetached({
      action: event.action,
      outcome: event.outcome,
      actorId: event.actorId,
      ...(event.targetType === undefined ? {} : { targetType: event.targetType }),
      ...(event.targetId === undefined ? {} : { targetId: event.targetId }),
      reason: event.reason ?? null,
      requestId: getRequestId() ?? null,
      ...(event.metadata === undefined ? {} : { metadata: event.metadata }),
    });
  }
}

/** The three cache commands a pending enrolment needs. */
interface CacheClientPort {
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}
