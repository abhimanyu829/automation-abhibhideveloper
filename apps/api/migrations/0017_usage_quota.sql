-- Phase 10 — usage metering and quota.
--
--   * billing_plan_entitlements gains a fifth capability, ai.period_tokens: the AI token allowance
--     (input plus output) for the billing period, an integer 1..1e12. 0013 is already applied and is not
--     edited; its two check constraints are dropped and re-added here with the wider definition.
--   * usage_quota_reservations is TENANT-owned: FORCE RLS, select/insert scoped to the current tenant (or
--     platform staff for select), update only to move a 'reserved' row to 'settled' or 'released', and
--     no delete policy. Reservations are evidence, never removed.

-- ── Entitlement capability ──────────────────────────────────────────────────

alter table billing_plan_entitlements
  drop constraint billing_plan_entitlements_capability_valid;
alter table billing_plan_entitlements
  drop constraint billing_plan_entitlements_value_shape;

alter table billing_plan_entitlements
  add constraint billing_plan_entitlements_capability_valid
    check (capability in (
      'workspace.max_count', 'ai.enabled', 'ai.allowed_models', 'ai.rpm_limit', 'ai.period_tokens'
    ));

alter table billing_plan_entitlements
  add constraint billing_plan_entitlements_value_shape
    check (
      (capability = 'workspace.max_count'
        and jsonb_typeof(value_json) = 'number'
        and value_json::text ~ '^[0-9]{1,9}$')
      or (capability = 'ai.enabled' and jsonb_typeof(value_json) = 'boolean')
      or (capability = 'ai.allowed_models' and jsonb_typeof(value_json) = 'array')
      or (capability = 'ai.rpm_limit'
        and jsonb_typeof(value_json) = 'number'
        and value_json::text ~ '^[0-9]{1,5}$'
        and (value_json::text)::integer between 1 and 10000)
      or (capability = 'ai.period_tokens'
        and jsonb_typeof(value_json) = 'number'
        and value_json::text ~ '^[0-9]{1,13}$'
        and (value_json::text)::bigint between 1 and 1000000000000)
    );

-- ── Quota reservations ──────────────────────────────────────────────────────

create table usage_quota_reservations (
  id                  uuid        primary key default gen_random_uuid(),
  tenant_id           uuid        not null references tenants (id) on delete cascade,
  workspace_id        uuid        not null references workspaces (id) on delete cascade,
  -- One reservation per request: a retried request cannot reserve twice.
  request_id          text        not null,
  resource            text        not null,
  period_start        timestamptz not null,
  period_end          timestamptz not null,
  reserved_qty        bigint      not null,
  final_qty           bigint,
  state               text        not null default 'reserved',
  created_by_user_id  uuid        references users (id) on delete set null,
  created_at          timestamptz not null default now(),
  settled_at          timestamptz,
  constraint usage_quota_reservations_request_shape
    check (request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  constraint usage_quota_reservations_resource_valid check (resource = 'ai_tokens'),
  constraint usage_quota_reservations_period_ordered check (period_end > period_start),
  constraint usage_quota_reservations_reserved_positive check (reserved_qty > 0),
  constraint usage_quota_reservations_final_nonnegative check (final_qty is null or final_qty >= 0),
  constraint usage_quota_reservations_state_valid
    check (state in ('reserved', 'settled', 'released')),
  constraint usage_quota_reservations_settled_consistent
    check ((state = 'reserved') = (settled_at is null)),
  unique (request_id)
);

create index usage_quota_reservations_bucket_idx
  on usage_quota_reservations (tenant_id, resource, period_start, state);

comment on table usage_quota_reservations is
  'In-flight and finished token quota reservations. Settled usage is read from ai_usage_events; this table only holds the not-yet-settled amount.';

-- ── Row-level security ──────────────────────────────────────────────────────

alter table usage_quota_reservations enable row level security;
alter table usage_quota_reservations force row level security;

create policy usage_quota_reservations_select on usage_quota_reservations
  for select using (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy usage_quota_reservations_insert on usage_quota_reservations
  for insert with check (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy usage_quota_reservations_update on usage_quota_reservations
  for update using (tenant_id = app_current_tenant_id() and state = 'reserved')
  with check (tenant_id = app_current_tenant_id() and state in ('settled', 'released'));

-- ── Grants ──────────────────────────────────────────────────────────────────
-- Default privileges give the runtime role DML on new tables. The grantee is discovered from the
-- catalogue (same approach as 0004 and 0014); delete and truncate are taken away.

do $$
declare
  grantee_name text;
begin
  for grantee_name in
    select distinct g.grantee
    from information_schema.role_table_grants g
    where g.table_name = 'billing_plans'
      and g.privilege_type = 'INSERT'
      and g.grantee <> current_user
      and g.grantee <> 'PUBLIC'
  loop
    execute format('revoke delete, truncate on usage_quota_reservations from %I', grantee_name);
  end loop;
end
$$;
