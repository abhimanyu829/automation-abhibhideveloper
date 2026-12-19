import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestApplication, type TestApplication } from '../helpers/test-app';
import { AuditService } from '../../src/audit/audit.service';
import { DatabaseService } from '../../src/database/database.service';
import { withTransaction, type RequestScope } from '../../src/database/transaction';
import { AutomationIdentityService } from '../../src/tenancy/automation-identity.service';

/**
 * Stage 5.3 — durable external identity mapping, tested through the real runtime role.
 *
 * The properties under test are the ones that would be expensive to get wrong later: one identity
 * per member per workspace, stable across repeated calls and concurrency, opaque and never derived
 * from an email address, invisible across tenants, retained (disabled) rather than deleted, and
 * unable to claim a provisioned environment.
 */

interface Fixture {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly memberId: string;
}

let application: TestApplication;
let database: DatabaseService;
let identities: AutomationIdentityService;
let fixture: Fixture;

async function scoped<T>(
  scope: RequestScope,
  run: (client: {
    query: (sql: string, params?: readonly unknown[]) => Promise<{ rows: unknown[] }>;
  }) => Promise<T>,
): Promise<T> {
  const client = await database.connect();
  try {
    return await withTransaction(client, scope, async (tx) =>
      run(
        tx as unknown as {
          query: (sql: string, params?: readonly unknown[]) => Promise<{ rows: unknown[] }>;
        },
      ),
    );
  } finally {
    client.release();
  }
}

const ownerScope = (): RequestScope => ({ userId: fixture.ownerId, tenantId: fixture.tenantId });

async function createTenantWithWorkspace(
  label: string,
): Promise<{ tenantId: string; workspaceId: string; memberId: string }> {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const memberId = randomUUID();

  await database.queryRows(
    `insert into users (id, email_normalized, email_display, status, email_verified_at)
     values ($1, $2, $2, 'active', now())`,
    [memberId, `${label}.${randomUUID().slice(0, 8)}@example.test`],
  );

  const client = await database.connect();
  try {
    await withTransaction(client, { userId: memberId, tenantId }, async (tx) => {
      await tx.query(`insert into tenants (id, name, slug, status) values ($1, $2, $3, 'active')`, [
        tenantId,
        `Identity ${label}`,
        `identity-${tenantId.slice(0, 8)}`,
      ]);
      await tx.query(
        `insert into workspaces (id, tenant_id, name, slug) values ($1, $2, 'General', 'general')`,
        [workspaceId, tenantId],
      );
    });
  } finally {
    client.release();
  }
  return { tenantId, workspaceId, memberId };
}

describe('automation external identities', () => {
  beforeAll(async () => {
    application = await startTestApplication({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    database = application.app.get(DatabaseService);
    identities = new AutomationIdentityService(database, application.app.get(AuditService));

    const tenantId = randomUUID();
    const workspaceId = randomUUID();
    const ownerId = randomUUID();
    const memberId = randomUUID();

    for (const [id, label] of [
      [ownerId, 'owner'],
      [memberId, 'member'],
    ] as const) {
      await database.queryRows(
        `insert into users (id, email_normalized, email_display, status, email_verified_at)
         values ($1, $2, $2, 'active', now())`,
        [id, `identity-${label}.${id.slice(0, 8)}@example.test`],
      );
    }

    const client = await database.connect();
    try {
      await withTransaction(client, { userId: ownerId, tenantId }, async (tx) => {
        await tx.query(
          `insert into tenants (id, name, slug, status) values ($1, 'Identity', $2, 'active')`,
          [tenantId, `identity-${tenantId.slice(0, 8)}`],
        );
        await tx.query(
          `insert into workspaces (id, tenant_id, name, slug) values ($1, $2, 'General', 'general')`,
          [workspaceId, tenantId],
        );
      });
    } finally {
      client.release();
    }

    fixture = { tenantId, workspaceId, ownerId, memberId };
  }, 180_000);

  afterAll(async () => {
    if (fixture !== undefined) {
      await database.queryRows(`delete from tenants where id = $1`, [fixture.tenantId]);
      await database.queryRows(`delete from users where id = any($1::uuid[])`, [
        [fixture.ownerId, fixture.memberId],
      ]);
    }
    await application?.close();
  });

  it('P5-033 creates one identity for an authorized workspace member', async () => {
    const identity = await identities.ensureIdentity(
      ownerScope(),
      fixture.workspaceId,
      fixture.memberId,
    );
    expect(identity.workspaceId).toBe(fixture.workspaceId);
    expect(identity.userId).toBe(fixture.memberId);
    expect(identity.state).toBe('pending');
    // Never a claim of readiness.
    expect(identity.state).not.toBe('provisioned');
  });

  it('P5-034 generates an opaque identifier that is neither the user id nor an email', async () => {
    const identity = await identities.ensureIdentity(
      ownerScope(),
      fixture.workspaceId,
      fixture.memberId,
    );
    expect(identity.externalUserId).toMatch(/^apu_[0-9a-f]{32}$/u);
    expect(identity.externalUserId).not.toContain(fixture.memberId);
    expect(identity.externalUserId).not.toContain('@');
    expect(identity.externalUserId).not.toContain('example');
  });

  it('P5-049 keeps the identifier stable across repeated calls', async () => {
    const first = await identities.ensureIdentity(
      ownerScope(),
      fixture.workspaceId,
      fixture.memberId,
    );
    const second = await identities.ensureIdentity(
      ownerScope(),
      fixture.workspaceId,
      fixture.memberId,
    );
    expect(second.id).toBe(first.id);
    expect(second.externalUserId).toBe(first.externalUserId);
    expect(second.createdAt).toBe(first.createdAt);
  });

  it('P5-038/P5-039/P5-048/P5-215 does not duplicate the mapping under concurrent creation', async () => {
    const other = await createTenantWithWorkspace('concurrent');
    const scope: RequestScope = { userId: other.memberId, tenantId: other.tenantId };
    // A second workspace-level member so the row is about a user with no identity yet.
    const racerId = randomUUID();
    await database.queryRows(
      `insert into users (id, email_normalized, email_display, status, email_verified_at)
       values ($1, $2, $2, 'active', now())`,
      [racerId, `racer.${racerId.slice(0, 8)}@example.test`],
    );

    const results = await Promise.all(
      Array.from({ length: 8 }, () => identities.ensureIdentity(scope, other.workspaceId, racerId)),
    );
    const distinctIds = new Set(results.map((identity) => identity.externalUserId));
    expect(distinctIds.size).toBe(1);

    const rows = await scoped(scope, (client) =>
      client.query(
        `select count(*)::int as count from automation_external_identities where workspace_id = $1 and user_id = $2`,
        [other.workspaceId, racerId],
      ),
    );
    expect((rows.rows[0] as { count: number }).count).toBe(1);

    // The same user in a second workspace gets a different identity: identifiers are
    // workspace-scoped, never reused across workspaces.
    const secondWorkspace = randomUUID();
    const client = await database.connect();
    try {
      await withTransaction(client, scope, async (tx) => {
        await tx.query(
          `insert into workspaces (id, tenant_id, name, slug) values ($1, $2, 'Second', 'second')`,
          [secondWorkspace, other.tenantId],
        );
      });
    } finally {
      client.release();
    }
    const elsewhere = await identities.ensureIdentity(scope, secondWorkspace, racerId);
    expect(elsewhere.externalUserId).not.toBe(results[0]?.externalUserId);

    await database.queryRows(`delete from tenants where id = $1`, [other.tenantId]);
    await database.queryRows(`delete from users where id = $1`, [racerId]);
  });

  it('P5-043 preserves the identity when the member changes their email address', async () => {
    const before = await identities.ensureIdentity(
      ownerScope(),
      fixture.workspaceId,
      fixture.memberId,
    );
    await database.queryRows(
      `update users set email_normalized = $2, email_display = $2 where id = $1`,
      [fixture.memberId, `renamed.${randomUUID().slice(0, 8)}@example.test`],
    );
    const after = await identities.ensureIdentity(
      ownerScope(),
      fixture.workspaceId,
      fixture.memberId,
    );
    expect(after.externalUserId).toBe(before.externalUserId);
    expect(after.id).toBe(before.id);
  });

  it('P5-040/P5-041 denies a foreign tenant any view of the mapping', async () => {
    const foreign = await createTenantWithWorkspace('foreign');
    // The foreign tenant holds a valid context of its own; the policy still hides our rows.
    const visible = await identities.listIdentities(
      { userId: foreign.memberId, tenantId: foreign.tenantId },
      fixture.workspaceId,
    );
    expect(visible).toEqual([]);

    // And a raw read at null scope sees nothing at all.
    const unscoped = await database.queryRows<{ count: string }>(
      `select count(*)::text as count from automation_external_identities where workspace_id = $1`,
      [fixture.workspaceId],
    );
    expect(unscoped[0]?.count).toBe('0');

    await database.queryRows(`delete from tenants where id = $1`, [foreign.tenantId]);
    await database.queryRows(`delete from users where id = $1`, [foreign.memberId]);
  });

  it('P5-050 keeps the mapping after a member is disabled, and re-enabling reuses it', async () => {
    const before = await identities.ensureIdentity(
      ownerScope(),
      fixture.workspaceId,
      fixture.memberId,
    );
    await identities.disableIdentity(ownerScope(), fixture.workspaceId, fixture.memberId);
    const list = await identities.listIdentities(ownerScope(), fixture.workspaceId);
    const disabled = list.find((identity) => identity.userId === fixture.memberId);
    expect(disabled?.state).toBe('disabled');
    expect(disabled?.externalUserId).toBe(before.externalUserId);

    // Re-ensuring does not mint a second identifier or resurrect the row silently.
    const again = await identities.ensureIdentity(
      ownerScope(),
      fixture.workspaceId,
      fixture.memberId,
    );
    expect(again.externalUserId).toBe(before.externalUserId);
    expect(again.state).toBe('disabled');
  });

  it('P5-051 retains history: no delete path exists for a runtime session', async () => {
    const deleted = await scoped(ownerScope(), (client) =>
      client.query(`delete from automation_external_identities where workspace_id = $1`, [
        fixture.workspaceId,
      ]),
    );
    expect(deleted.rows).toEqual([]);

    const remaining = await identities.listIdentities(ownerScope(), fixture.workspaceId);
    expect(remaining.length).toBeGreaterThan(0);
  });

  it('refuses a state or identifier shape the schema does not allow', async () => {
    for (const [externalId, state] of [
      ['provisioned-lookalike', 'pending'],
      [`apu_${'a'.repeat(32)}`, 'provisioned'],
    ] as const) {
      let thrown: unknown;
      try {
        await scoped(ownerScope(), (client) =>
          client.query(
            `insert into automation_external_identities
               (id, tenant_id, workspace_id, user_id, external_user_id, state)
             values ($1, $2, $3, $4, $5, $6)`,
            [randomUUID(), fixture.tenantId, fixture.workspaceId, randomUUID(), externalId, state],
          ),
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `${state} / ${externalId} must be refused`).toBeInstanceOf(Error);
    }
  });

  it('P5-196 records a mapping decision in the audit trail without the identifier', async () => {
    const memberId = randomUUID();
    await database.queryRows(
      `insert into users (id, email_normalized, email_display, status, email_verified_at)
       values ($1, $2, $2, 'active', now())`,
      [memberId, `identity-p5196.${memberId.slice(0, 8)}@example.test`],
    );
    const identity = await identities.ensureIdentity(ownerScope(), fixture.workspaceId, memberId);

    const rows = await scoped(ownerScope(), (client) =>
      client.query(
        `select action, outcome, target_id, metadata
           from audit_events
          where tenant_id = $1 and action = 'automation.identity.created'
          order by occurred_at desc
          limit 5`,
        [fixture.tenantId],
      ),
    );
    const events = rows.rows as readonly {
      action: string;
      outcome: string;
      target_id: string;
      metadata: Record<string, unknown>;
    }[];
    // A mapping decision is auditable even though it is automatic: without this, the first time a
    // customer's workspaces appear in the vendor's system would leave no trace in the SaaS record.
    expect(events.length).toBeGreaterThan(0);
    expect(events[0]).toMatchObject({
      action: 'automation.identity.created',
      outcome: 'success',
      target_id: fixture.workspaceId,
      metadata: { provider: 'activepieces', state: 'pending' },
    });
    // The external identifier is a reference another system trusts, so it stays out of the trail.
    expect(JSON.stringify(events)).not.toContain(identity.externalUserId);
  });
});
