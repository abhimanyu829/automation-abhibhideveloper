-- Phase 4: row-level security and least-privilege write restrictions.
--
-- Defence in depth, not the primary control. Service-layer authorization decides what a
-- caller *may* do; these policies ensure that even a forgotten `where tenant_id = …`
-- cannot read or write another tenant's rows.
--
-- Context contract
-- -----------------
-- Two transaction-local settings carry the request's verified identity:
--   app.user_id    — the authenticated user for this transaction
--   app.tenant_id  — the tenant whose membership was verified for this transaction
--
-- They are set with set_config(name, value, true), so they expire when the transaction
-- ends. A pooled connection therefore cannot leak one request's tenant into the next;
-- RLS-181/182 prove that with a real pool. The helper always writes both keys, using an
-- empty string when a value is absent, so a stale session-level value can never survive
-- as a silent default: an unset tenant is NULL, and NULL comparisons match nothing.
--
-- Fail-closed rules encoded here
--   * no context  → no tenant rows visible, and inserts into tenant tables are rejected
--   * malformed   → the cast to uuid raises, which aborts the statement
--   * FORCE is on → the table owner is bound by the policies too. The only role that can
--                   bypass them is a superuser or a BYPASSRLS role, and `saas_app` is
--                   neither (verified by tests and by the role bootstrap script).
--
-- Global tables (users, user_security, mfa_recovery_codes, auth_sessions, the one-time
-- token tables, roles, permissions, role_permissions, platform_staff_memberships) carry
-- no tenant policy because they are not tenant-owned. They are protected by write
-- restrictions at the bottom of this file plus service-layer authorization, and that
-- split is documented in phase-4-database-model.md.

-- ── Context accessors ────────────────────────────────────────────────────────────

create function app_current_user_id() returns uuid
  language sql
  stable
  as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;

create function app_current_tenant_id() returns uuid
  language sql
  stable
  as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;

comment on function app_current_tenant_id() is
  'Tenant verified for the current transaction, or NULL. NULL matches nothing, so policies fail closed.';

-- ── tenants ──────────────────────────────────────────────────────────────────────

alter table tenants enable row level security;
alter table tenants force row level security;

-- A user may see a tenant they hold a visible membership in, or the tenant they are
-- currently acting inside. The subquery reads tenant_memberships, whose own policy is
-- evaluated in turn (self-visibility by user_id); there is no policy cycle.
create policy tenants_select on tenants
  for select using (
    id = app_current_tenant_id()
    or exists (
      select 1 from tenant_memberships m
      where m.tenant_id = tenants.id
        and m.user_id = app_current_user_id()
        and m.status = 'active'
    )
  );

-- Tenant creation happens before any membership can exist, so insertion requires an
-- authenticated user rather than an existing membership. The service creates the tenant,
-- its owner membership and its first workspace in one transaction (ADR-013 §Bootstrap).
create policy tenants_insert on tenants
  for insert with check (app_current_user_id() is not null);

create policy tenants_update on tenants
  for update using (id = app_current_tenant_id())
  with check (id = app_current_tenant_id());

-- No DELETE policy: tenants are closed, never deleted (identity history must survive).

-- ── tenant_memberships ───────────────────────────────────────────────────────────

alter table tenant_memberships enable row level security;
alter table tenant_memberships force row level security;

create policy tenant_memberships_select on tenant_memberships
  for select using (
    tenant_id = app_current_tenant_id()
    or user_id = app_current_user_id()
  );

create policy tenant_memberships_insert on tenant_memberships
  for insert with check (tenant_id = app_current_tenant_id());

create policy tenant_memberships_update on tenant_memberships
  for update using (tenant_id = app_current_tenant_id())
  with check (tenant_id = app_current_tenant_id());

-- No DELETE policy: memberships are removed by status, so audit history stays coherent.

-- ── workspaces ───────────────────────────────────────────────────────────────────

alter table workspaces enable row level security;
alter table workspaces force row level security;

create policy workspaces_select on workspaces
  for select using (tenant_id = app_current_tenant_id());

create policy workspaces_insert on workspaces
  for insert with check (tenant_id = app_current_tenant_id());

create policy workspaces_update on workspaces
  for update using (tenant_id = app_current_tenant_id())
  with check (tenant_id = app_current_tenant_id());

-- ── workspace_memberships ────────────────────────────────────────────────────────

alter table workspace_memberships enable row level security;
alter table workspace_memberships force row level security;

create policy workspace_memberships_select on workspace_memberships
  for select using (
    tenant_id = app_current_tenant_id()
    or user_id = app_current_user_id()
  );

create policy workspace_memberships_insert on workspace_memberships
  for insert with check (tenant_id = app_current_tenant_id());

create policy workspace_memberships_update on workspace_memberships
  for update using (tenant_id = app_current_tenant_id())
  with check (tenant_id = app_current_tenant_id());

-- ── invitations ──────────────────────────────────────────────────────────────────

alter table invitations enable row level security;
alter table invitations force row level security;

-- Administrators see their tenant's invitations. An invitee can see only the invitation
-- addressed to their own verified email — that is what makes acceptance possible without
-- first knowing the tenant, and it is narrow enough not to reveal tenant existence.
create policy invitations_select on invitations
  for select using (
    tenant_id = app_current_tenant_id()
    or exists (
      select 1 from users u
      where u.id = app_current_user_id()
        and u.email_verified_at is not null
        and u.email_normalized = invitations.email_normalized
    )
  );

create policy invitations_insert on invitations
  for insert with check (tenant_id = app_current_tenant_id());

create policy invitations_update on invitations
  for update using (tenant_id = app_current_tenant_id())
  with check (tenant_id = app_current_tenant_id());

-- ── audit_events (append-only) ───────────────────────────────────────────────────

alter table audit_events enable row level security;
alter table audit_events force row level security;

create policy audit_events_select on audit_events
  for select using (
    tenant_id = app_current_tenant_id()
    or (tenant_id is null and actor_id = app_current_user_id())
  );

-- Writes are allowed for the current tenant and for tenant-less account events. An event
-- cannot be forged into another tenant's history.
create policy audit_events_insert on audit_events
  for insert with check (tenant_id is null or tenant_id = app_current_tenant_id());

create function audit_events_are_append_only() returns trigger
  language plpgsql
  as $$
begin
  raise exception 'audit_events is append-only; record a correcting event instead'
    using errcode = 'insufficient_privilege';
end;
$$;

create trigger audit_events_no_update_or_delete
  before update or delete on audit_events
  for each row execute function audit_events_are_append_only();

create trigger audit_events_no_truncate
  before truncate on audit_events
  for each statement execute function audit_events_are_append_only();

-- ── automation_environment_bindings ──────────────────────────────────────────────

alter table automation_environment_bindings enable row level security;
alter table automation_environment_bindings force row level security;

create policy automation_bindings_select on automation_environment_bindings
  for select using (tenant_id = app_current_tenant_id());

create policy automation_bindings_insert on automation_environment_bindings
  for insert with check (tenant_id = app_current_tenant_id());

create policy automation_bindings_update on automation_environment_bindings
  for update using (tenant_id = app_current_tenant_id())
  with check (tenant_id = app_current_tenant_id());

-- ── Global tables: no tenant policy, but no application write access either ─────
--
-- The runtime role receives DML on every table the migrator creates (default privileges
-- in infra/docker/postgres/init/01-init-roles.sh). Three catalogues must not be writable
-- by a compromised API process:
--
--   roles / permissions / role_permissions — otherwise privilege drift becomes a single
--       INSERT away, defeating the whole permission model;
--   platform_staff_memberships — otherwise a customer session could mint a platform
--       administrator, which is exactly the escalation §6.3 forbids.
--
-- The grantee name is discovered from the catalogue rather than written here, because
-- this file must not hard-code an environment's role name.

do $$
declare
  grantee_name text;
begin
  for grantee_name in
    select distinct g.grantee
    from information_schema.role_table_grants g
    where g.table_name in (
        'roles', 'permissions', 'role_permissions', 'platform_staff_memberships'
      )
      and g.privilege_type in ('INSERT', 'UPDATE', 'DELETE')
      and g.grantee <> current_user
  loop
    execute format(
      'revoke insert, update, delete on roles, permissions, role_permissions, platform_staff_memberships from %I',
      grantee_name
    );
  end loop;
end;
$$;
