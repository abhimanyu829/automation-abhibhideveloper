import type { QueryResult, QueryResultRow } from 'pg';
import type { Logger } from 'pino';
import { describe, expect, it } from 'vitest';
import {
  SessionService,
  evaluateSession,
  planSessionCreation,
  type SessionRow,
  type SessionTransactionRunner,
} from '../../src/auth/session.service';
import { hashSecret } from '../../src/auth/secret';
import type { DatabaseService } from '../../src/database/database.service';
import type { RequestScope, Transaction } from '../../src/database/transaction';
import { parseEnvironment, type AppConfig } from '../../src/config/parse-env';
import { MINIMAL_ENV } from '../helpers/config-fixture';

/**
 * Session lifetime and rotation (SES-036…SES-045).
 *
 * These run against a fake transaction, not a database: the point is the decision logic —
 * which bound expires first, when the renewal is refused, and that rotation is guarded by
 * the old secret. The SQL shape matters only where it enforces a rule (the `where` clause of
 * a rotation and the row count of a renewal), and that is what the fake checks.
 *
 * The real statements are exercised against PostgreSQL in
 * `test/integration/auth.test.ts`.
 */

const CONFIG: AppConfig = parseEnvironment(MINIMAL_ENV);
const NOW = new Date('2026-05-03T10:00:00.000Z');
/** The exact secret the fake rows are keyed by; validation looks rows up by its digest. */
const PRESENTED = 'presented-secret';
const PRESENTED_HASH = hashSecret(PRESENTED);
const USER_ID = '11111111-1111-4111-8111-111111111111';

function stubLogger(): Logger {
  const logger = {
    child: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return logger as unknown as Logger;
}

type MutableSessionRow = { -readonly [K in keyof SessionRow]: SessionRow[K] };

function rowResult<Row extends QueryResultRow>(
  rows: Row[],
  rowCount: number = rows.length,
): QueryResult<Row> {
  return { command: 'SELECT', rowCount, oid: 0, fields: [], rows };
}

function at(params: readonly unknown[], index: number): unknown {
  const value = params[index];
  if (value === undefined) {
    throw new Error(`fake transaction received no parameter ${index}`);
  }
  return value;
}

function asDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

/**
 * An in-memory impression of `auth_sessions` that understands exactly the statements
 * `SessionService` issues.
 *
 * Deliberately not a general SQL emulator: it records every query so a test can assert on
 * the guard clauses, and it fails loudly when it sees a statement it does not model, so a
 * new statement cannot sneak past the tests unnoticed.
 */
class FakeSessionStore {
  readonly queries: Array<{ readonly sql: string; readonly params: readonly unknown[] }> = [];
  readonly byToken = new Map<string, MutableSessionRow>();
  readonly byId = new Map<string, MutableSessionRow>();
  /** Simulates a revocation landing between the read and the renewal write. */
  refuseRenewal = false;
  /** Overrides the account status the joined row reports. */
  userStatus = 'active';

  readonly runner: SessionTransactionRunner = {
    run: async <T>(scope: RequestScope | null, work: (tx: Transaction) => Promise<T>): Promise<T> =>
      work(this.transaction(scope)),
  };

  tokenHashes(): string[] {
    return [...this.byToken.keys()];
  }

  private transaction(scope: RequestScope | null): Transaction {
    return {
      scope,
      query: async <T extends QueryResultRow>(
        sql: string,
        params?: readonly unknown[],
      ): Promise<QueryResult<T>> =>
        this.execute(sql, [...(params ?? [])]) as unknown as QueryResult<T>,
    };
  }

  private execute(sql: string, params: readonly unknown[]): QueryResult<QueryResultRow> {
    const compact = sql.replace(/\s+/gu, ' ').trim();
    this.queries.push({ sql: compact, params });

    if (compact.startsWith('insert into auth_sessions')) {
      const row: MutableSessionRow = {
        id: String(at(params, 0)),
        user_id: String(at(params, 1)),
        csrf_secret_hash: String(at(params, 3)),
        auth_level: String(at(params, 4)),
        idle_expires_at: asDate(at(params, 7)),
        absolute_expires_at: asDate(at(params, 8)),
        revoked_at: null,
        user_status: this.userStatus,
      };
      this.byToken.set(String(at(params, 2)), row);
      this.byId.set(row.id, row);
      return rowResult([], 1);
    }

    if (compact.includes('join users u on u.id = s.user_id')) {
      const row = this.byToken.get(String(at(params, 0)));
      return rowResult(
        row === undefined ? [] : [{ ...row, user_status: this.userStatus }],
        row === undefined ? 0 : 1,
      );
    }

    if (compact.includes('set last_seen_at = $2')) {
      const row = this.byToken.get(String(at(params, 0)));
      if (row === undefined || row.revoked_at !== null || this.refuseRenewal) {
        return rowResult([], 0);
      }
      const idle = asDate(at(params, 2));
      const clamped =
        idle.getTime() > row.absolute_expires_at.getTime() ? row.absolute_expires_at : idle;
      row.idle_expires_at = clamped;
      return rowResult([], 1);
    }

    if (compact.includes('token_hash = $2')) {
      const row = this.byId.get(String(at(params, 0)));
      if (row === undefined || row.revoked_at !== null) {
        return rowResult([], 0);
      }
      const expected = params[6];
      if (expected !== null && expected !== undefined) {
        const current = this.hashFor(row);
        if (current !== String(expected)) {
          return rowResult([], 0);
        }
      }
      this.byToken.delete(this.hashFor(row));
      const level = params[5];
      row.idle_expires_at = asDate(at(params, 4));
      if (level !== null && level !== undefined) {
        row.auth_level = String(level);
      }
      this.byToken.set(String(at(params, 1)), row);
      return rowResult([], 1);
    }

    if (compact.includes('set revoked_at = $3') && compact.includes('user_id = $2')) {
      const row = this.byId.get(String(at(params, 0)));
      if (row === undefined || row.user_id !== String(at(params, 1)) || row.revoked_at !== null) {
        return rowResult([], 0);
      }
      row.revoked_at = asDate(at(params, 2));
      return rowResult([], 1);
    }

    if (compact.includes('set revoked_at = $3')) {
      let revoked = 0;
      const except = params[1];
      for (const row of this.byId.values()) {
        if (row.user_id !== String(at(params, 0)) || row.revoked_at !== null) {
          continue;
        }
        if (except !== null && except !== undefined && row.id === String(except)) {
          continue;
        }
        row.revoked_at = asDate(at(params, 2));
        revoked += 1;
      }
      return rowResult([], revoked);
    }

    if (compact.includes('set revoked_at = $2')) {
      const row = this.byId.get(String(at(params, 0)));
      if (row === undefined || row.revoked_at !== null) {
        return rowResult([], 0);
      }
      row.revoked_at = asDate(at(params, 1));
      return rowResult([], 1);
    }

    if (compact.startsWith('select id, created_at, last_seen_at, client_label')) {
      const rows = [...this.byId.values()]
        .filter((row) => row.user_id === String(at(params, 0)) && row.revoked_at === null)
        .map((row) => ({
          id: row.id,
          created_at: NOW,
          last_seen_at: NOW,
          client_label: 'Chrome 131 on Windows',
        }));
      return rowResult(rows);
    }

    throw new Error(`fake session store does not model this statement: ${compact.slice(0, 120)}`);
  }

  /** The token hash currently pointing at a row, so rotation can assert on the old value. */
  private hashFor(row: MutableSessionRow): string {
    for (const [hash, candidate] of this.byToken) {
      if (candidate === row) {
        return hash;
      }
    }
    return '';
  }
}

function serviceFor(store: FakeSessionStore, now: Date = NOW): SessionService {
  return new SessionService(CONFIG, stubLogger(), {} as DatabaseService, {
    runner: store.runner,
    now: () => now,
  });
}

function baseRow(overrides: Partial<SessionRow> = {}): MutableSessionRow {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    user_id: USER_ID,
    csrf_secret_hash: 'a'.repeat(64),
    auth_level: 'mfa',
    idle_expires_at: new Date(NOW.getTime() + 60 * 60_000),
    absolute_expires_at: new Date(NOW.getTime() + 720 * 3_600_000),
    revoked_at: null,
    user_status: 'active',
    ...overrides,
  };
}

describe('session creation', () => {
  it('SES-036 stores only digests and returns the raw secrets exactly once', async () => {
    const store = new FakeSessionStore();
    const service = serviceFor(store);

    const created = await service.createSession({
      userId: USER_ID,
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      authLevel: 'mfa',
    });

    const insert = store.queries.find((query) => query.sql.startsWith('insert into auth_sessions'));
    expect(insert).toBeDefined();
    const persisted = JSON.stringify(insert?.params ?? []);
    // Neither secret may be reachable from the row; only their SHA-256 digests are stored.
    expect(persisted).not.toContain(created.secret);
    expect(persisted).not.toContain(created.csrfSecret);
    expect(created.secret).toHaveLength(43);
    expect(created.csrfSecret).not.toBe(created.secret);
    expect(insert?.params).toContain('Chrome 131 on Windows');
  });

  it('SES-037 the idle bound is the configured window and never exceeds the absolute bound', async () => {
    const plan = planSessionCreation({ userAgent: undefined }, NOW, CONFIG);
    const idleMinutes = (plan.idleExpiresAt.getTime() - NOW.getTime()) / 60_000;
    const absoluteHours = (plan.absoluteExpiresAt.getTime() - NOW.getTime()) / 3_600_000;

    expect(idleMinutes).toBe(CONFIG.auth.sessionIdleTimeoutMinutes);
    expect(absoluteHours).toBe(CONFIG.auth.sessionAbsoluteTimeoutHours);

    // A shorter override is honoured, a longer one is clamped: a caller cannot ask for a
    // session that outlives configuration.
    const shortened = planSessionCreation(
      { userAgent: undefined, idleTimeoutMinutes: 5 },
      NOW,
      CONFIG,
    );
    expect((shortened.idleExpiresAt.getTime() - NOW.getTime()) / 60_000).toBe(5);
    const lengthened = planSessionCreation(
      { userAgent: undefined, idleTimeoutMinutes: 10_000 },
      NOW,
      CONFIG,
    );
    expect(lengthened.idleExpiresAt.getTime()).toBe(plan.idleExpiresAt.getTime());
  });
});

describe('session validation', () => {
  it('SES-038 an idle-expired session is refused and is not renewed', async () => {
    const store = new FakeSessionStore();
    store.byToken.set(PRESENTED_HASH, baseRow({ idle_expires_at: new Date(NOW.getTime() - 1) }));
    const service = serviceFor(store);

    const verdict = await service.validate(PRESENTED);

    expect(verdict).toEqual({ ok: false, reason: 'expired_idle' });
    expect(store.queries.some((query) => query.sql.includes('set last_seen_at = $2'))).toBe(false);
  });

  it('SES-039 an absolutely expired session is refused even when it was recently used', async () => {
    const store = new FakeSessionStore();
    store.byToken.set(
      PRESENTED_HASH,
      baseRow({
        absolute_expires_at: new Date(NOW.getTime() - 1),
        idle_expires_at: new Date(NOW.getTime() + 60 * 60_000),
      }),
    );

    const verdict = await serviceFor(store).validate(PRESENTED);

    expect(verdict).toEqual({ ok: false, reason: 'expired_absolute' });
  });

  it('SES-040 a revoked session is refused before any expiry logic runs', async () => {
    const store = new FakeSessionStore();
    store.byToken.set(PRESENTED_HASH, baseRow({ revoked_at: new Date(NOW.getTime() - 1_000) }));

    const verdict = await serviceFor(store).validate(PRESENTED);

    expect(verdict).toEqual({ ok: false, reason: 'revoked' });
  });

  it('SES-041 a session belonging to a non-active account is refused immediately', async () => {
    const store = new FakeSessionStore();
    store.byToken.set(PRESENTED_HASH, baseRow());
    store.userStatus = 'suspended';

    const verdict = await serviceFor(store).validate(PRESENTED);

    // Not "expired": the account state is checked before any time-based bound so a
    // suspension takes effect on the next request, not at the next idle timeout.
    expect(verdict).toEqual({ ok: false, reason: 'user_not_active' });
  });

  it('SES-042 a live session is renewed and the renewal is clamped to the absolute bound', async () => {
    const store = new FakeSessionStore();
    const absolute = new Date(NOW.getTime() + 10 * 60_000);
    store.byToken.set(PRESENTED_HASH, baseRow({ absolute_expires_at: absolute }));

    const verdict = await serviceFor(store).validate(PRESENTED);

    expect(verdict.ok).toBe(true);
    if (!verdict.ok) {
      throw new Error('expected the session to validate');
    }
    expect(verdict.renewal.idleExpiresAt.getTime()).toBe(absolute.getTime());
    expect(verdict.session.userId).toBe(USER_ID);
    expect(verdict.session.csrfSecretHash).toBe('a'.repeat(64));
  });

  it('SES-043 a renewal that matches no row is refused as revoked', async () => {
    const store = new FakeSessionStore();
    store.byToken.set(PRESENTED_HASH, baseRow());
    store.refuseRenewal = true;

    const verdict = await serviceFor(store).validate(PRESENTED);

    // A logout racing this request must win; the guarded UPDATE row count is the verdict.
    expect(verdict).toEqual({ ok: false, reason: 'revoked' });
  });

  it('SES-044 an empty or unknown secret is refused without touching the database', async () => {
    const store = new FakeSessionStore();

    expect(await serviceFor(store).validate('   ')).toEqual({ ok: false, reason: 'unknown' });
    expect(store.queries).toHaveLength(0);
    expect(await serviceFor(store).validate('never-issued')).toEqual({
      ok: false,
      reason: 'unknown',
    });
  });
});

describe('session rotation', () => {
  it('SES-045 rotation replaces the stored digest and kills the previous secret', async () => {
    const store = new FakeSessionStore();
    const service = serviceFor(store);
    const created = await service.createSession({
      userId: USER_ID,
      userAgent: undefined,
      authLevel: 'primary',
    });

    const rotated = await service.rotate(created.sessionId, {
      expectedSecret: created.secret,
      authLevel: 'mfa',
    });
    if (rotated === null) {
      throw new Error('rotation was refused');
    }

    expect(rotated.secret).not.toBe(created.secret);
    expect(rotated.csrfSecret).not.toBe(created.csrfSecret);
    // The pre-rotation secret is gone: this is the fixation defence.
    expect(await service.validate(created.secret)).toEqual({ ok: false, reason: 'unknown' });
    const renewed = await service.validate(rotated.secret);
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) {
      throw new Error('the rotated session did not validate');
    }
    expect(renewed.session.authLevel).toBe('mfa');
  });

  it('SES-046 rotation with a stale secret changes nothing', async () => {
    const store = new FakeSessionStore();
    const service = serviceFor(store);
    const created = await service.createSession({
      userId: USER_ID,
      userAgent: undefined,
      authLevel: 'mfa',
    });
    const first = await service.rotate(created.sessionId, { expectedSecret: created.secret });
    if (first === null) {
      throw new Error('the first rotation was refused');
    }

    // A replayed pre-rotation cookie must not be able to rotate the session back to itself.
    const replayed = await service.rotate(created.sessionId, { expectedSecret: created.secret });

    expect(replayed).toBeNull();
    expect((await service.validate(first.secret)).ok).toBe(true);
  });

  it('SES-047 a revoked session cannot be rotated', async () => {
    const store = new FakeSessionStore();
    const service = serviceFor(store);
    const created = await service.createSession({
      userId: USER_ID,
      userAgent: undefined,
      authLevel: 'mfa',
    });

    expect(await service.revoke(created.sessionId, 'logout')).toBe(true);
    expect(await service.rotate(created.sessionId, { expectedSecret: created.secret })).toBeNull();
    // Revocation is idempotent and never resurrects a row.
    expect(await service.revoke(created.sessionId, 'logout')).toBe(false);
  });
});

describe('session listing and revocation', () => {
  it('SES-048 the session list never selects a digest or a secret', async () => {
    const store = new FakeSessionStore();
    const service = serviceFor(store);
    const created = await service.createSession({
      userId: USER_ID,
      userAgent: undefined,
      authLevel: 'mfa',
    });

    const sessions = await service.listForUser(USER_ID, created.sessionId);

    const listQuery = store.queries.find((query) => query.sql.startsWith('select id, created_at'));
    expect(listQuery).toBeDefined();
    expect(listQuery?.sql).not.toContain('token_hash');
    expect(listQuery?.sql).not.toContain('csrf_secret_hash');
    const serialised = JSON.stringify(sessions);
    expect(serialised).not.toContain(created.secret);
    expect(serialised).not.toContain(created.csrfSecret);
    expect(sessions[0]?.current).toBe(true);
  });

  it('SES-049 revoke-all spares only the session named as the caller', async () => {
    const store = new FakeSessionStore();
    const service = serviceFor(store);
    const first = await service.createSession({
      userId: USER_ID,
      userAgent: undefined,
      authLevel: 'mfa',
    });
    const second = await service.createSession({
      userId: USER_ID,
      userAgent: undefined,
      authLevel: 'mfa',
    });

    const revoked = await service.revokeAllForUser(USER_ID, 'logout_all', {
      exceptSessionId: second.sessionId,
    });

    expect(revoked).toBe(1);
    expect((await service.validate(first.secret)).ok).toBe(false);
    expect((await service.validate(second.secret)).ok).toBe(true);
  });

  it('SES-050 a session id owned by someone else cannot be revoked', async () => {
    const store = new FakeSessionStore();
    const service = serviceFor(store);
    const created = await service.createSession({
      userId: USER_ID,
      userAgent: undefined,
      authLevel: 'mfa',
    });

    const otherUser = '22222222-2222-4222-8222-222222222222';
    expect(await service.revokeOwnedBy(created.sessionId, otherUser, 'revoked_by_user')).toBe(
      false,
    );
    expect((await service.validate(created.secret)).ok).toBe(true);
  });
});

describe('session evaluation ordering', () => {
  it('SES-051 privilege level and account status are evaluated from the joined row', () => {
    const active = evaluateSession(baseRow({ auth_level: 'primary' }), NOW, CONFIG);
    expect(active.ok).toBe(true);
    if (!active.ok) {
      throw new Error('expected an active primary session');
    }
    expect(active.session.authLevel).toBe('primary');

    // An unrecognised level is a refusal, never a silent upgrade.
    expect(evaluateSession(baseRow({ auth_level: 'root' }), NOW, CONFIG)).toEqual({
      ok: false,
      reason: 'unknown',
    });
  });
});
