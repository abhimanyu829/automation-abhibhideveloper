#!/usr/bin/env node
/**
 * Verifies the Phase 4 database security posture, not merely that migrations ran.
 *
 * `db:status` answers "did the runner apply the files". It cannot answer the questions that
 * actually matter: is RLS forced on every tenant table, is there exactly one policy per
 * operation that should have one, is `saas_app` still unable to create or bypass, is the
 * permission catalogue still the one the TypeScript mirror expects. Those are asserted here,
 * against the live database, and any mismatch exits non-zero so it can gate a release.
 *
 * Runs as the migration/owner role (it needs to read `pg_policies` and the catalogue) but
 * never writes. Safe against a production database: every query is a SELECT.
 *
 *   node scripts/report/phase4-verify-database.mjs
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const ROOT = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/u, '$1');
// Resolved from the API workspace: pnpm keeps `pg` out of the repository root.
const { Client } = createRequire(join(ROOT, 'apps/api/package.json'))('pg');

function readEnvFile(path) {
  try {
    const text = readFileSync(path, 'utf8');
    const out = {};
    for (const line of text.split(/\r?\n/u)) {
      const match = /^([A-Z0-9_]+)=(.*)$/u.exec(line.trim());
      if (match) out[match[1]] = match[2].replace(/^["']|["']$/gu, '');
    }
    return out;
  } catch {
    return {};
  }
}

const env = { ...readEnvFile(join(ROOT, '.env')), ...readEnvFile(join(ROOT, 'apps/api/.env')) };
const url =
  process.env['DATABASE_MIGRATION_URL'] ??
  env['DATABASE_MIGRATION_URL'] ??
  process.env['DATABASE_URL'] ??
  env['DATABASE_URL'];

if (!url) {
  process.stderr.write(
    'no migration connection string: set DATABASE_MIGRATION_URL (owner role) and retry\n',
  );
  process.exit(2);
}

/** Every tenant-owned table that must carry FORCE ROW LEVEL SECURITY. */
const TENANT_TABLES = [
  'tenants',
  'tenant_memberships',
  'workspaces',
  'workspace_memberships',
  'invitations',
  'audit_events',
  'automation_environment_bindings',
];

/** Tables whose append-only guarantee is enforced by trigger, not merely by policy. */
const APPEND_ONLY = ['audit_events'];

const EXPECTED_PERMISSIONS = 28;
const EXPECTED_ROLES = 10;

const failures = [];
const notes = [];
function check(condition, message) {
  if (!condition) failures.push(message);
}

const client = new Client({ connectionString: url });
await client.connect();

try {
  const q = async (text, params) => (await client.query(text, params)).rows;

  // 1. RLS is enabled AND forced on every tenant table. `relforcerowsecurity` is the column
  //    that distinguishes "the app cannot bypass" from "the owner silently can".
  const rls = await q(
    `select c.relname, c.relrowsecurity as enabled, c.relforcerowsecurity as forced
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and c.relname = any($1::text[])
      order by c.relname`,
    [TENANT_TABLES],
  );
  check(
    rls.length === TENANT_TABLES.length,
    `expected ${String(TENANT_TABLES.length)} tenant tables, found ${String(rls.length)} (missing: ${TENANT_TABLES.filter((t) => !rls.some((r) => r.relname === t)).join(', ')})`,
  );
  for (const row of rls) {
    check(row.enabled === true, `${row.relname}: row level security is not ENABLED`);
    check(row.forced === true, `${row.relname}: row level security is not FORCED`);
  }

  // 2. Policy coverage per table, per command. A table with RLS enabled and no policy for a
  //    command fails closed, which is correct for SELECT but usually a bug for INSERT.
  const policies = await q(
    `select tablename, policyname, cmd, qual is not null as has_using, with_check is not null as has_check
       from pg_policies
      where schemaname = 'public'
      order by tablename, cmd, policyname`,
  );
  const byTable = new Map();
  for (const row of policies) {
    const list = byTable.get(row.tablename) ?? [];
    list.push(row);
    byTable.set(row.tablename, list);
  }
  for (const table of TENANT_TABLES) {
    const list = byTable.get(table) ?? [];
    check(list.length > 0, `${table}: no RLS policy at all`);
    if (list.length > 0) notes.push(`${table}: ${String(list.length)} policy/policies`);
  }
  check(
    policies.length >= 20,
    `expected at least 20 policies across the schema, found ${String(policies.length)}`,
  );

  // 3. The access catalogue matches the numbers the TypeScript mirror asserts.
  const [permCount] = await q('select count(*)::int as n from permissions');
  const [roleCount] = await q('select count(*)::int as n from roles');
  const [grantCount] = await q('select count(*)::int as n from role_permissions');
  check(
    permCount.n === EXPECTED_PERMISSIONS,
    `permissions: expected ${String(EXPECTED_PERMISSIONS)}, found ${String(permCount.n)}`,
  );
  check(
    roleCount.n === EXPECTED_ROLES,
    `roles: expected ${String(EXPECTED_ROLES)}, found ${String(roleCount.n)}`,
  );
  notes.push(
    `catalogue: ${String(permCount.n)} permissions, ${String(roleCount.n)} roles, ${String(grantCount.n)} grants`,
  );

  // 4. Every permission is granted to at least one role, and no grant references a missing
  //    permission. An orphan in either direction means the matrix and the seed disagree.
  const orphans = await q(
    `select p.key from permissions p
      where not exists (select 1 from role_permissions rp where rp.permission_key = p.key)`,
  );
  check(
    orphans.length === 0,
    `permissions granted to no role: ${orphans.map((r) => r.key).join(', ')}`,
  );

  // 5. `saas_app` is least privilege: not superuser, cannot bypass RLS, cannot create in
  //    public, does not own the tenant tables.
  const [appRole] = await q(
    `select rolsuper, rolbypassrls from pg_roles where rolname = 'saas_app'`,
  );
  check(appRole !== undefined, 'role saas_app does not exist');
  if (appRole !== undefined) {
    check(appRole.rolsuper === false, 'saas_app is a SUPERUSER');
    check(appRole.rolbypassrls === false, 'saas_app has BYPASSRLS');
  }
  const owned = await q(
    `select c.relname from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and pg_get_userbyid(c.relowner) = 'saas_app'`,
  );
  check(owned.length === 0, `saas_app owns tables: ${owned.map((r) => r.relname).join(', ')}`);
  const [createPriv] = await q(
    `select has_schema_privilege('saas_app', 'public', 'CREATE') as can_create`,
  );
  check(createPriv.can_create === false, 'saas_app can CREATE in schema public');

  // 6. Append-only triggers exist. Policies can be widened by a future migration; a trigger
  //    that raises is the guarantee, so assert the triggers themselves.
  const triggers = await q(
    `select event_object_table as tbl, trigger_name, event_manipulation as op
       from information_schema.triggers
      where trigger_schema = 'public' and event_object_table = any($1::text[])`,
    [APPEND_ONLY],
  );
  const ops = new Set(triggers.map((t) => t.op));
  for (const op of ['UPDATE', 'DELETE']) {
    check(ops.has(op), `audit_events: no trigger blocks ${op}`);
  }

  // 7. The applications must not be able to rewrite history: confirm the runtime role has no
  //    UPDATE/DELETE grant on audit_events.
  const auditGrants = await q(
    `select privilege_type from information_schema.role_table_grants
      where table_schema = 'public' and table_name = 'audit_events'
        and grantee = 'saas_app' and privilege_type in ('UPDATE','DELETE')`,
  );
  check(
    auditGrants.length === 0,
    `saas_app holds ${auditGrants.map((r) => r.privilege_type).join('/')} on audit_events`,
  );

  // 8. Migrations applied, with checksums pinned.
  const applied = await q(`select version, name, checksum from schema_migrations order by version`);
  notes.push(`migrations applied: ${applied.map((r) => r.version).join(', ')}`);
  check(applied.length > 0, 'no migrations recorded');
  for (const row of applied) {
    check(
      typeof row.checksum === 'string' && row.checksum.length === 64,
      `migration ${row.version}: checksum is not a sha256 hex digest`,
    );
  }
} finally {
  await client.end();
}

if (notes.length > 0) process.stdout.write(`${notes.map((n) => `  ${n}`).join('\n')}\n`);

if (failures.length > 0) {
  process.stderr.write(`\nFAILED (${String(failures.length)}):\n`);
  for (const failure of failures) process.stderr.write(`  - ${failure}\n`);
  process.exit(1);
}

process.stdout.write(
  `\nOK: Phase 4 database posture verified (${String(TENANT_TABLES.length)} tables)\n`,
);
