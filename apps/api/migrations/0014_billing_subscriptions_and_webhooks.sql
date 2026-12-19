-- Phase 8 — billing subscriptions, payments and the provider webhook ledger.
--
--   * billing_customers, billing_checkout_attempts, billing_subscriptions, billing_payments are
--     TENANT-owned: FORCE RLS, select where tenant_id = app_current_tenant_id() (or platform staff),
--     insert/update scoped to the current tenant, no delete policy.
--   * billing_webhook_events is GLOBAL and staff-read-only. It stores no request body, only its SHA-256.
--     The runtime role has NO insert/update policy on it: the SECURITY DEFINER functions below are the
--     only writer. Because the table is FORCE RLS, even its owner is subject to policies, so the owner
--     (the role running this migration) gets explicit, owner-only policies that the functions rely on.
--   * A trigger on billing_subscriptions enforces two invariants whatever the application does:
--     canceled/expired are terminal, and status may become 'active' only inside a verified provider
--     event (app.billing_event_id set). Defence in depth, not a boundary against a hostile insider.
--   * billing_supersede_published_versions exists because 0013 deliberately gives no update policy on
--     published versions; publishing a new version must supersede the previous one through a staff-gated
--     definer function.
--
-- The runtime role name is not hard-coded (same approach as 0004): it is the role holding INSERT on a
-- table the migrator created.

-- ── Customers ───────────────────────────────────────────────────────────────

create table billing_customers (
  id                    uuid        primary key default gen_random_uuid(),
  tenant_id             uuid        not null references tenants (id) on delete cascade,
  provider              text        not null,
  provider_customer_id  text,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint billing_customers_provider_shape check (provider ~ '^[a-z][a-z0-9_-]{1,31}$'),
  unique (tenant_id)
);

-- ── Checkout attempts ───────────────────────────────────────────────────────

create table billing_checkout_attempts (
  id                        uuid        primary key default gen_random_uuid(),
  tenant_id                 uuid        not null references tenants (id) on delete cascade,
  idempotency_key           text        not null,
  price_id                  uuid        not null references billing_plan_prices (id) on delete restrict,
  actor_user_id             uuid        references users (id) on delete set null,
  state                     text        not null default 'creating',
  provider_subscription_id  text,
  hosted_url                text,
  failure_code              text,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  constraint billing_checkout_attempts_key_shape check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  constraint billing_checkout_attempts_state_valid check (state in ('creating', 'created', 'failed')),
  unique (tenant_id, idempotency_key)
);

-- ── Subscriptions ───────────────────────────────────────────────────────────

create table billing_subscriptions (
  id                        uuid        primary key default gen_random_uuid(),
  tenant_id                 uuid        not null references tenants (id) on delete cascade,
  price_id                  uuid        not null references billing_plan_prices (id) on delete restrict,
  plan_version_id           uuid        not null references billing_plan_versions (id) on delete restrict,
  checkout_attempt_id       uuid        not null unique references billing_checkout_attempts (id) on delete restrict,
  provider_subscription_id  text        not null unique,
  status                    text        not null default 'pending',
  cancel_at_period_end      boolean     not null default false,
  current_period_start      timestamptz,
  current_period_end        timestamptz,
  past_due_since            timestamptz,
  last_event_at             timestamptz,
  cancel_requested_at       timestamptz,
  cancel_requested_by       uuid        references users (id) on delete set null,
  cancel_reason             text,
  created_at                timestamptz not null default now(),
  updated_at                timestamptz not null default now(),
  constraint billing_subscriptions_status_valid
    check (status in ('pending', 'active', 'past_due', 'canceled', 'expired')),
  constraint billing_subscriptions_provider_id_not_blank check (btrim(provider_subscription_id) <> '')
);

-- One live subscription per tenant.
create unique index billing_subscriptions_one_live_idx
  on billing_subscriptions (tenant_id) where status in ('pending', 'active', 'past_due');
create index billing_subscriptions_tenant_idx on billing_subscriptions (tenant_id, created_at desc);

-- ── Payments ────────────────────────────────────────────────────────────────

create table billing_payments (
  id                    uuid        primary key default gen_random_uuid(),
  tenant_id             uuid        not null references tenants (id) on delete cascade,
  subscription_id       uuid        not null references billing_subscriptions (id) on delete restrict,
  provider_payment_id   text        not null unique,
  provider_invoice_id   text,
  amount_minor          bigint      not null,
  currency              char(3)     not null,
  status                text        not null,
  provider_created_at   timestamptz,
  receipt_url           text,
  mismatch              boolean     not null default false,
  safe_metadata         jsonb       not null default '{}'::jsonb,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint billing_payments_amount_nonnegative check (amount_minor >= 0),
  constraint billing_payments_currency_shape check (currency ~ '^[A-Z]{3}$'),
  constraint billing_payments_status_not_blank check (btrim(status) <> ''),
  constraint billing_payments_metadata_object check (jsonb_typeof(safe_metadata) = 'object')
);
create index billing_payments_tenant_idx on billing_payments (tenant_id, created_at desc);
create index billing_payments_subscription_idx on billing_payments (subscription_id);

-- ── Webhook ledger ──────────────────────────────────────────────────────────

create table billing_webhook_events (
  id                 uuid        primary key default gen_random_uuid(),
  provider           text        not null,
  provider_event_id  text        not null,
  event_type         text        not null,
  body_sha256        text        not null,
  -- Column kept for the contract in design.md; rows are only written after verification.
  signature_verified boolean     not null default true,
  state              text        not null default 'received',
  failure_reason     text,
  event_created_at   timestamptz,
  received_at        timestamptz not null default now(),
  processed_at       timestamptz,
  constraint billing_webhook_events_provider_shape check (provider ~ '^[a-z][a-z0-9_-]{1,31}$'),
  constraint billing_webhook_events_event_id_shape check (provider_event_id ~ '^[A-Za-z0-9._:-]{1,200}$'),
  constraint billing_webhook_events_type_shape check (event_type ~ '^[A-Za-z0-9._:-]{1,100}$'),
  constraint billing_webhook_events_sha_shape check (body_sha256 ~ '^[0-9a-f]{64}$'),
  constraint billing_webhook_events_state_valid
    check (state in ('received', 'processed', 'quarantined', 'failed')),
  unique (provider, provider_event_id)
);

comment on table billing_webhook_events is
  'Verified provider events. No body is stored, only its SHA-256. Written only through billing_record_webhook_event / billing_finish_webhook_event.';

-- ── Row-level security ──────────────────────────────────────────────────────

alter table billing_customers          enable row level security;
alter table billing_checkout_attempts  enable row level security;
alter table billing_subscriptions      enable row level security;
alter table billing_payments           enable row level security;
alter table billing_webhook_events     enable row level security;

alter table billing_customers          force row level security;
alter table billing_checkout_attempts  force row level security;
alter table billing_subscriptions      force row level security;
alter table billing_payments           force row level security;
alter table billing_webhook_events     force row level security;

create policy billing_customers_select on billing_customers
  for select using (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy billing_customers_insert on billing_customers
  for insert with check (tenant_id = app_current_tenant_id());
create policy billing_customers_update on billing_customers
  for update using (tenant_id = app_current_tenant_id())
  with check (tenant_id = app_current_tenant_id());

create policy billing_checkout_attempts_select on billing_checkout_attempts
  for select using (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy billing_checkout_attempts_insert on billing_checkout_attempts
  for insert with check (tenant_id = app_current_tenant_id());
create policy billing_checkout_attempts_update on billing_checkout_attempts
  for update using (tenant_id = app_current_tenant_id())
  with check (tenant_id = app_current_tenant_id());

create policy billing_subscriptions_select on billing_subscriptions
  for select using (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy billing_subscriptions_insert on billing_subscriptions
  for insert with check (tenant_id = app_current_tenant_id());
create policy billing_subscriptions_update on billing_subscriptions
  for update using (tenant_id = app_current_tenant_id())
  with check (tenant_id = app_current_tenant_id());

create policy billing_payments_select on billing_payments
  for select using (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy billing_payments_insert on billing_payments
  for insert with check (tenant_id = app_current_tenant_id());
create policy billing_payments_update on billing_payments
  for update using (tenant_id = app_current_tenant_id())
  with check (tenant_id = app_current_tenant_id());

create policy billing_webhook_events_select_staff on billing_webhook_events
  for select using (app_is_platform_staff());

-- Owner-only policies for the SECURITY DEFINER functions (FORCE RLS applies to the owner too). They are
-- bound TO the migration role, never to the runtime role, so the runtime role still has no insert path.
do $$
declare
  owner_role text := current_user;
begin
  execute format(
    'create policy billing_webhook_events_owner_insert on billing_webhook_events for insert to %I with check (true)',
    owner_role);
  execute format(
    'create policy billing_webhook_events_owner_select on billing_webhook_events for select to %I using (true)',
    owner_role);
  execute format(
    'create policy billing_webhook_events_owner_update on billing_webhook_events for update to %I using (true) with check (true)',
    owner_role);
  -- Cross-tenant lookup of a provider subscription id (billing_resolve_provider_subscription).
  execute format(
    'create policy billing_subscriptions_owner_select on billing_subscriptions for select to %I using (true)',
    owner_role);
  -- Supersede a previously published version (billing_supersede_published_versions).
  execute format(
    'create policy billing_plan_versions_owner_supersede on billing_plan_versions for update to %I using (status = ''published'') with check (status = ''superseded'')',
    owner_role);
end
$$;

-- ── Subscription invariants trigger ─────────────────────────────────────────

create function billing_subscriptions_guard() returns trigger
  language plpgsql
  as $$
begin
  if tg_op = 'UPDATE' and old.status in ('canceled', 'expired') and new.status is distinct from old.status then
    raise exception 'billing subscription status % is terminal', old.status
      using errcode = '23514';
  end if;
  if new.status = 'active'
     and (tg_op = 'INSERT' or old.status is distinct from 'active')
     and coalesce(current_setting('app.billing_event_id', true), '') = '' then
    raise exception 'billing subscription may become active only while applying a verified provider event'
      using errcode = '23514';
  end if;
  return new;
end
$$;

create trigger billing_subscriptions_guard
  before insert or update on billing_subscriptions
  for each row execute function billing_subscriptions_guard();

-- ── SECURITY DEFINER functions ──────────────────────────────────────────────

create function billing_record_webhook_event(
  p_provider text,
  p_event_id text,
  p_event_type text,
  p_body_sha256 text,
  p_event_created_at timestamptz
) returns table (id uuid, state text, is_new boolean)
  language plpgsql
  security definer
  set search_path = pg_catalog, public
  as $$
#variable_conflict use_column
declare
  v_id    uuid;
  v_state text;
begin
  insert into public.billing_webhook_events as e
    (provider, provider_event_id, event_type, body_sha256, event_created_at)
  values (p_provider, p_event_id, p_event_type, p_body_sha256, p_event_created_at)
  on conflict (provider, provider_event_id) do nothing
  returning e.id, e.state into v_id, v_state;

  if v_id is not null then
    return query select v_id, v_state, true;
    return;
  end if;

  select e.id, e.state into v_id, v_state
  from public.billing_webhook_events e
  where e.provider = p_provider and e.provider_event_id = p_event_id;

  return query select v_id, v_state, false;
end
$$;

create function billing_resolve_provider_subscription(p_provider_subscription_id text)
  returns table (subscription_id uuid, tenant_id uuid, checkout_attempt_id uuid)
  language sql
  stable
  security definer
  set search_path = pg_catalog, public
  as $$
    select s.id, s.tenant_id, s.checkout_attempt_id
    from public.billing_subscriptions s
    where s.provider_subscription_id = p_provider_subscription_id
  $$;

-- Forward-only: received -> processed|quarantined|failed, failed -> processed|quarantined|failed.
-- processed and quarantined are terminal. Returns whether a transition happened.
create function billing_finish_webhook_event(p_id uuid, p_state text, p_reason text)
  returns boolean
  language plpgsql
  security definer
  set search_path = pg_catalog, public
  as $$
declare
  v_rows integer;
begin
  if p_state not in ('processed', 'quarantined', 'failed') then
    raise exception 'invalid webhook event target state' using errcode = '22023';
  end if;

  update public.billing_webhook_events e
     set state = p_state,
         failure_reason = case when p_state = 'processed' then null else left(p_reason, 200) end,
         processed_at = case when p_state = 'failed' then null else now() end
   where e.id = p_id
     and e.state in ('received', 'failed');

  get diagnostics v_rows = row_count;
  return v_rows > 0;
end
$$;

-- Staff-gated: a new version is published by staff, which supersedes the previous published one.
create function billing_supersede_published_versions(p_plan_id uuid, p_except_version_id uuid)
  returns integer
  language plpgsql
  security definer
  set search_path = pg_catalog, public
  as $$
declare
  v_rows integer;
begin
  if not public.app_is_platform_staff() then
    raise exception 'platform staff only' using errcode = '42501';
  end if;

  update public.billing_plan_versions v
     set status = 'superseded', updated_at = now()
   where v.plan_id = p_plan_id
     and v.status = 'published'
     and v.id is distinct from p_except_version_id;

  get diagnostics v_rows = row_count;
  return v_rows;
end
$$;

-- ── Grants ──────────────────────────────────────────────────────────────────

revoke all on function billing_record_webhook_event(text, text, text, text, timestamptz) from public;
revoke all on function billing_resolve_provider_subscription(text) from public;
revoke all on function billing_finish_webhook_event(uuid, text, text) from public;
revoke all on function billing_supersede_published_versions(uuid, uuid) from public;

do $$
declare
  grantee_name text;
  found_any boolean := false;
begin
  for grantee_name in
    select distinct g.grantee
    from information_schema.role_table_grants g
    where g.table_name = 'billing_plans'
      and g.privilege_type = 'INSERT'
      and g.grantee <> current_user
      and g.grantee <> 'PUBLIC'
  loop
    found_any := true;
    execute format('grant execute on function billing_record_webhook_event(text, text, text, text, timestamptz) to %I', grantee_name);
    execute format('grant execute on function billing_resolve_provider_subscription(text) to %I', grantee_name);
    execute format('grant execute on function billing_finish_webhook_event(uuid, text, text) to %I', grantee_name);
    execute format('grant execute on function billing_supersede_published_versions(uuid, uuid) to %I', grantee_name);
    -- The ledger is written only through the functions above.
    execute format('revoke insert, update, delete, truncate on billing_webhook_events from %I', grantee_name);
  end loop;
  if not found_any then
    -- Scratch databases (migration lifecycle tests) have no default privileges, hence no runtime role;
    -- 0004 skips in the same situation. Nothing can call the functions there, which is the safe default.
    raise notice 'no runtime role holds INSERT on billing_plans; billing function execute not granted';
  end if;
end
$$;
