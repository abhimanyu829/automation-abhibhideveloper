import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../../src/database/database.service';
import { computeChecksum, normalizeSql } from '../../src/database/migrations/runner';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

let app: TestApplication;
let database: DatabaseService;

beforeAll(async () => {
  app = await startTestApplication();
  database = app.app.get(DatabaseService);
});

afterAll(async () => {
  await app.close();
});

describe('database connectivity (P1-DB)', () => {
  it('P1-DB-001 connects using the configured application role', async () => {
    const probe = await database.probe();
    expect(probe.ok).toBe(true);
    expect(typeof probe.latencyMs).toBe('number');

    const rows = await database.queryRows<{ current_user: string }>('select current_user');
    expect(rows[0]?.current_user).toBe('saas_app');
  });

  it('P1-DB-008 the runtime role is not a superuser and cannot create objects', async () => {
    const roles = await database.queryRows<{
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
    }>('select rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = current_user');
    expect(roles[0]).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false });

    await expect(
      database.query('create table p1_db_008_should_fail (id integer primary key)'),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('P1-DB-009 queries are parameterized and injection attempts stay literal', async () => {
    const payload = "'; drop table platform_metadata; --";

    const rows = await database.queryRows<{ value: string }>('select $1::text as value', [payload]);
    expect(rows[0]?.value).toBe(payload);

    const stillThere = await database.queryRows<{ count: string }>(
      'select count(*)::text as count from platform_metadata',
    );
    expect(Number(stillThere[0]?.count)).toBeGreaterThanOrEqual(1);
  });

  it('P1-DB-010 connection and statement timeouts are applied', async () => {
    const rows = await database.queryRows<{ setting: string }>(
      "select setting from pg_settings where name in ('statement_timeout')",
    );
    expect(rows[0]?.setting).not.toBe('0');

    const timeoutMs = Number.parseInt(rows[0]?.setting ?? '0', 10);
    expect(timeoutMs).toBe(app.config.database.statementTimeoutMs);
  });

  it('P1-DB-002 invalid credentials fail safely without a live connection', async () => {
    const broken = await startTestApplication({
      DATABASE_URL: 'postgres://saas_app:wrong-password@127.0.0.1:55832/saas',
      STORAGE_AUTO_CREATE_BUCKET: 'false',
      ENABLE_API_DOCS: 'false',
    });
    try {
      const brokenDatabase = broken.app.get(DatabaseService);
      const probe = await brokenDatabase.probe();
      expect(probe.ok).toBe(false);
      expect(typeof probe.message).toBe('string');
      expect(probe.message).not.toContain('wrong-password');
      expect(broken.logs.text()).not.toContain('wrong-password');
    } finally {
      await broken.close();
    }
  });
});

describe('migration state (P1-DB)', () => {
  it('P1-DB-005 migration status matches the applied files on disk', async () => {
    const applied = await database.queryRows<{ version: string; name: string; checksum: string }>(
      'select version, name, checksum from schema_migrations order by version',
    );

    expect(applied.length).toBeGreaterThanOrEqual(1);
    expect(applied[0]?.version).toBe('0001');

    const filePath = path.resolve(__dirname, '../../migrations/0001_platform_metadata.sql');
    const rawSql = fs.readFileSync(filePath, 'utf8');
    expect(applied[0]?.checksum).toBe(computeChecksum(rawSql));
    expect(normalizeSql(rawSql)).toContain('create table');
  });

  it('P1-DB-014 the seeded infrastructure metadata is present and readable by the app role', async () => {
    const rows = await database.queryRows<{ key: string; value: string }>(
      'select key, value from platform_metadata order by key',
    );

    const bootstrap = rows.find((row) => row.key === 'schema_bootstrap');
    expect(bootstrap?.value).toBe('phase-1');
  });

  it(
    'P1-DB-006 re-running the migration command is safe and applies nothing',
    { timeout: 120_000 },
    () => {
      const apiRoot = path.resolve(__dirname, '../..');
      const output = execFileSync(
        'node',
        ['node_modules/tsx/dist/cli.mjs', 'src/database/cli/migrate.ts', 'up'],
        {
          cwd: apiRoot,
          encoding: 'utf8',
          timeout: 60_000,
          env: process.env,
        },
      );

      expect(output).toContain('No pending migrations');
      expect(output).not.toContain('Applied 0001');
    },
  );

  it(
    'P1-DB-007 a failing migration is reported with actionable, non-secret output',
    { timeout: 120_000 },
    async () => {
      const apiRoot = path.resolve(__dirname, '../..');
      let stderr = '';
      let exitCode = 0;

      try {
        execFileSync(
          'node',
          ['node_modules/tsx/dist/cli.mjs', 'src/database/cli/migrate.ts', 'status'],
          {
            cwd: apiRoot,
            encoding: 'utf8',
            timeout: 60_000,
            env: {
              ...process.env,
              MIGRATION_DATABASE_URL: 'postgres://saas_migrator:wrong@127.0.0.1:55832/saas',
            },
            stdio: 'pipe',
          },
        );
      } catch (error) {
        const failure = error as { status?: number; stderr?: string; stdout?: string };
        exitCode = failure.status ?? 1;
        stderr = `${failure.stderr ?? ''}${failure.stdout ?? ''}`;
      }

      expect(exitCode).not.toBe(0);
      expect(stderr).not.toContain('wrong');
      expect(stderr.toLowerCase()).toMatch(/fail|error|denied|auth/);
    },
  );
});

describe('seed hygiene (P1-DB)', () => {
  it('P1-DB-004 the schema holds only tables an approved phase has created', async () => {
    const tables = await database.queryRows<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
    );

    const names = tables.map((row) => row.table_name);
    // This test began as "migration 0001 creates only infrastructure metadata"; its value
    // is drift detection, so the expected inventory is maintained here explicitly.
    //
    //   Phase 1 — platform_metadata, and the migration ledger itself.
    //   Phase 4 — identity, tenancy, authorization and audit (migrations 0002-0004), plus the
    //             automation-binding contract (0005-0007).
    //   Phase 5 — the external identity mapping (0008) and embedding signing-key metadata (0009).
    //
    // No Activepieces table is ever listed: that system owns its own database (APB-231). The two
    // Phase 5 additions were reviewed against that rule: neither mirrors a vendor table, and the
    // signing-key table holds a secret *reference*, never key material.
    //
    //   Phase 7 -- the AI control plane (0011): provider and model catalogue, price history, per-workspace
    //             policy, workspace access keys, budget reservations and the usage ledger. Seven tables,
    //             all platform-owned; none mirrors a vendor table, and a provider row holds a credential
    //             *reference* (`env:OPENAI_API_KEY`), never key material.
    expect(names).toEqual([
      'ai_access_keys',
      'ai_budget_reservations',
      'ai_model_catalog',
      'ai_model_prices',
      'ai_provider_configs',
      'ai_usage_events',
      'ai_workspace_policies',
      'audit_events',
      'auth_sessions',
      'automation_environment_bindings',
      'automation_external_identities',
      'automation_signing_keys',
      'automation_template_versions',
      'automation_templates',
      // Phase 8 billing (0013, 0014).
      'billing_checkout_attempts',
      'billing_customers',
      'billing_payments',
      'billing_plan_entitlements',
      'billing_plan_prices',
      'billing_plan_versions',
      'billing_plans',
      'billing_provider_plans',
      'billing_subscriptions',
      'billing_webhook_events',
      'email_verification_tokens',
      'invitations',
      'mfa_recovery_codes',
      'password_reset_tokens',
      'permissions',
      'platform_metadata',
      'platform_staff_memberships',
      'role_permissions',
      'roles',
      'schema_migrations',
      'tenant_memberships',
      'tenants',
      'usage_quota_reservations',
      'user_security',
      'users',
      'workspace_memberships',
      'workspaces',
    ]);
  });
});
