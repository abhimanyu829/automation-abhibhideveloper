import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditService, sanitizeMetadata } from '../../src/audit/audit.service';
import { DatabaseService } from '../../src/database/database.service';
import { withTransaction } from '../../src/database/transaction';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * The security record (AUD-191…200).
 *
 * These assertions run against the real append-only table as the real runtime role, so
 * "cannot be rewritten" is demonstrated rather than asserted: the UPDATE and DELETE below
 * are issued as `saas_app` and must not change a single row.
 */
describe('audit events (P4-AUD)', () => {
  let testApp: TestApplication;
  let database: DatabaseService;
  let audit: AuditService;
  const tenantId = randomUUID();
  const userId = randomUUID();

  beforeAll(async () => {
    testApp = await startTestApplication({ NODE_ENV: 'test' });
    database = testApp.app.get(DatabaseService);
    audit = testApp.app.get(AuditService);

    const client = await database.connect();
    try {
      // The tenant INSERT policy requires a non-null actor; the actor row itself is not
      // tenant-scoped, so it is created in the same transaction before the tenant.
      await withTransaction(client, { userId, tenantId: null }, async (tx) => {
        await tx.query(
          `insert into users (id, email_normalized, email_display, status) values ($1, $2, $2, 'active')`,
          [userId, `p4-audit-${userId.slice(0, 8)}@example.test`],
        );
        await tx.query(`insert into tenants (id, name, slug) values ($1, 'Audit tenant', $2)`, [
          tenantId,
          `audit-${tenantId.slice(0, 8)}`,
        ]);
        await tx.query(`select set_config('app.tenant_id', $1, true)`, [tenantId]);
        await tx.query(
          `insert into tenant_memberships (tenant_id, user_id, role_id) values ($1, $2, 'tenant_owner')`,
          [tenantId, userId],
        );
      });
    } finally {
      client.release();
    }
  });

  afterAll(async () => {
    const client = await database.connect();
    try {
      // audit_events has no DELETE policy; the tenant cascade is what removes them.
      await withTransaction(client, { userId, tenantId }, async (tx) => {
        await tx.query('delete from tenants where id = $1', [tenantId]);
      });
      // Audit rows for a deleted tenant are retained deliberately; clean up by hand as the
      // owner of the test data so repeated runs do not accumulate.
      await withTransaction(client, { userId, tenantId: null }, async (tx) => {
        await tx.query('delete from audit_events where actor_id = $1', [userId]);
        await tx.query('delete from users where id = $1', [userId]);
      });
    } finally {
      client.release();
    }
    await testApp.close();
  });

  it('P4-AUD-191 records an event inside the caller transaction and reads it back', async () => {
    const client = await database.connect();
    try {
      const written = await withTransaction(client, { userId, tenantId }, async (tx) => {
        const id = await audit.record(tx, {
          action: 'auth.login',
          outcome: 'success',
          actorId: userId,
          tenantId,
          targetType: 'session',
          metadata: { method: 'password', mfa: false },
        });
        const rows = await tx.query<{ action: string; outcome: string; actor_type: string }>(
          'select action, outcome, actor_type from audit_events where id = $1',
          [id],
        );
        return rows.rows;
      });

      expect(written).toEqual([{ action: 'auth.login', outcome: 'success', actor_type: 'user' }]);
    } finally {
      client.release();
    }
  });

  it('P4-AUD-192 a rolled-back transaction leaves no audit row behind', async () => {
    const client = await database.connect();
    const marker = `tenant.rollback.${randomUUID()}`;
    try {
      await expect(
        withTransaction(client, { userId, tenantId }, async (tx) => {
          await audit.record(tx, { action: marker, outcome: 'failure', actorId: userId, tenantId });
          throw new Error('deliberate rollback');
        }),
      ).rejects.toThrow(/deliberate rollback/u);

      const after = await withTransaction(client, { userId, tenantId }, async (tx) =>
        tx.query('select id from audit_events where action = $1', [marker]),
      );
      expect(after.rows).toEqual([]);
    } finally {
      client.release();
    }
  });

  it('P4-AUD-193 credential-shaped metadata is redacted before it is stored', async () => {
    const client = await database.connect();
    try {
      const stored = await withTransaction(client, { userId, tenantId }, async (tx) => {
        const id = await audit.record(tx, {
          action: 'auth.login',
          outcome: 'denied',
          actorId: userId,
          tenantId,
          // A careless caller: every one of these must be neutralised.
          metadata: {
            password: 'hunter2-correct-horse',
            session_token: 'abc123',
            mfa_seed: 'JBSWY3DPEHPK3PXP',
            recovery_code: 'abcd-efgh-jkmn',
            nested: { token: 'deep' },
            ok: true,
          },
        });
        const rows = await tx.query<{ metadata: Record<string, unknown> }>(
          'select metadata from audit_events where id = $1',
          [id],
        );
        return rows.rows.at(0)?.metadata;
      });

      const serialized = JSON.stringify(stored);
      expect(serialized).not.toContain('hunter2');
      expect(serialized).not.toContain('JBSWY3DPEHPK3PXP');
      expect(serialized).not.toContain('abcd-efgh-jkmn');
      expect(stored).toMatchObject({
        password: '[redacted]',
        session_token: '[redacted]',
        mfa_seed: '[redacted]',
        recovery_code: '[redacted]',
        nested: '[omitted]',
        ok: true,
      });
    } finally {
      client.release();
    }
  });

  it('P4-AUD-194 the sanitizer bounds size and depth', () => {
    const many = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`k${index}`, 'x'.repeat(1000)]),
    );
    const sanitized = sanitizeMetadata(many);

    expect(Object.keys(sanitized).length).toBeLessThanOrEqual(24);
    expect(Buffer.byteLength(JSON.stringify(sanitized), 'utf8')).toBeLessThanOrEqual(4096);
    expect(Object.values(sanitized).every((value) => String(value).length <= 256)).toBe(true);
    expect(sanitizeMetadata(undefined)).toEqual({});
  });

  it('P4-AUD-195 an audit row cannot be updated or deleted by the runtime role', async () => {
    const client = await database.connect();
    const marker = `tenant.tamper.${randomUUID()}`;
    try {
      const outcome = await withTransaction(client, { userId, tenantId }, async (tx) => {
        const id = await audit.record(tx, {
          action: marker,
          outcome: 'success',
          actorId: userId,
          tenantId,
        });
        // RLS refuses by making the row invisible, so the write reports zero rows rather
        // than raising. Either behaviour is a refusal; zero rows is what we assert.
        const updated = await tx.query('update audit_events set outcome = $1 where id = $2', [
          'failure',
          id,
        ]);
        const deleted = await tx.query('delete from audit_events where id = $1', [id]);
        const reread = await tx.query<{ outcome: string }>(
          'select outcome from audit_events where id = $1',
          [id],
        );
        return {
          updated: updated.rowCount,
          deleted: deleted.rowCount,
          outcome: reread.rows.at(0)?.outcome,
        };
      });

      expect(outcome).toEqual({ updated: 0, deleted: 0, outcome: 'success' });
    } finally {
      client.release();
    }
  });

  it('P4-AUD-196 an event cannot be forged into another tenant', async () => {
    const client = await database.connect();
    const foreignTenant = randomUUID();
    try {
      await expect(
        withTransaction(client, { userId, tenantId }, async (tx) => {
          await audit.record(tx, {
            action: 'tenant.forged',
            outcome: 'success',
            actorId: userId,
            tenantId: foreignTenant,
          });
        }),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      client.release();
    }
  });

  it('P4-AUD-197 the detached path records a refused action without a surrounding transaction', async () => {
    const marker = `auth.login.refused.${randomUUID()}`;
    await audit.recordDetached({
      action: marker,
      outcome: 'denied',
      // A refused attempt against a real account: the record names the account so its
      // owner (and platform staff) can see the attack, and so 0004's self-visibility
      // branch applies.
      actorId: userId,
      reason: 'invalid_credentials',
      requestId: 'req-p4-aud-197',
    });

    const client = await database.connect();
    try {
      const rows = await withTransaction(client, { userId, tenantId: null }, async (tx) =>
        tx.query<{ outcome: string; actor_type: string; request_id: string }>(
          'select outcome, actor_type, request_id from audit_events where action = $1',
          [marker],
        ),
      );
      expect(rows.rows).toEqual([
        { outcome: 'denied', actor_type: 'user', request_id: 'req-p4-aud-197' },
      ]);
    } finally {
      client.release();
    }
  });

  it('P4-AUD-199 a denial reason is persisted in metadata instead of being dropped', async () => {
    const client = await database.connect();
    try {
      const stored = await withTransaction(client, { userId, tenantId }, async (tx) => {
        const id = await audit.record(tx, {
          action: 'workspace.members.read',
          outcome: 'denied',
          actorId: userId,
          tenantId,
          // audit_events has no reason column; a silently dropped reason would make the
          // denial unauditable, so the service folds it into metadata.
          reason: 'missing_permission',
        });
        const rows = await tx.query<{ metadata: Record<string, unknown> }>(
          'select metadata from audit_events where id = $1',
          [id],
        );
        return rows.rows.at(0)?.metadata;
      });

      expect(stored).toMatchObject({ reason: 'missing_permission' });
    } finally {
      client.release();
    }
  });
  it('P4-AUD-198 an invalid outcome is refused by the table, not silently stored', async () => {
    const client = await database.connect();
    try {
      await expect(
        withTransaction(client, { userId, tenantId }, async (tx) => {
          // Bypass the service's typing to prove the database is the last line of defence.
          await tx.query(
            `insert into audit_events (actor_type, actor_id, tenant_id, action, outcome)
             values ('user', $1, $2, 'tenant.invalid_outcome', 'maybe')`,
            [userId, tenantId],
          );
        }),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      client.release();
    }
  });
});
