-- Phase 8 — billing catalogue: plans, immutable plan versions, prices, entitlements, provider plan map.
--
-- Shape of the model, stated once:
--
--   * Every table here is a GLOBAL platform resource. None carries a tenant id.
--   * A plan version is edited as a DRAFT by platform staff and then published. A published version, and
--     its prices and entitlements, are immutable: there is deliberately no update policy that matches a
--     published row, and no delete policy on any table in this file. Changing what a customer buys means
--     publishing a new version, never editing the old one.
--   * The request path (a tenant-scoped transaction) can read only published versions of plans that are
--     not archived. Drafts are staff-only.
--   * Money is a bigint in minor units with an explicit currency. There is no floating-point column.
--   * billing_provider_plans maps one price to one provider plan. It is insert-only so a price never
--     silently changes the provider plan it was sold under.
--   * Tenant-owned tables (customers, checkout attempts, subscriptions, payments) and the webhook table
--     arrive in 0014.

-- ── Plans ───────────────────────────────────────────────────────────────────

create table billing_plans (
  id                  uuid        primary key default gen_random_uuid(),
  slug                text        not null,
  status              text        not null default 'draft',
  created_by_user_id  uuid        references users (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint billing_plans_slug_shape check (slug ~ '^[a-z][a-z0-9-]{2,63}$'),
  constraint billing_plans_status_valid check (status in ('draft', 'active', 'archived')),
  unique (slug)
);

comment on table billing_plans is
  'Global plan identity. Content lives in billing_plan_versions; this row only says whether the plan is offered.';

-- ── Plan versions ───────────────────────────────────────────────────────────

create table billing_plan_versions (
  id            uuid        primary key default gen_random_uuid(),
  plan_id       uuid        not null references billing_plans (id) on delete restrict,
  version       integer     not null,
  name          text        not null,
  description   text        not null default '',
  status        text        not null default 'draft',
  published_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint billing_plan_versions_version_positive check (version >= 1),
  constraint billing_plan_versions_name_not_blank check (btrim(name) <> ''),
  constraint billing_plan_versions_status_valid
    check (status in ('draft', 'published', 'superseded')),
  -- A version has a publication time exactly when it is no longer a draft. A superseded version keeps
  -- the time it was published, so the check is "draft <=> no published_at" rather than
  -- "published <=> published_at", which would erase the history of a superseded version.
  constraint billing_plan_versions_published_consistent
    check ((status = 'draft') = (published_at is null)),
  unique (plan_id, version)
);

-- At most one draft per plan: two people cannot be editing diverging drafts of the same plan.
create unique index billing_plan_versions_one_draft_idx
  on billing_plan_versions (plan_id) where status = 'draft';
create index billing_plan_versions_plan_idx on billing_plan_versions (plan_id, version desc);

-- ── Prices ──────────────────────────────────────────────────────────────────

create table billing_plan_prices (
  id               uuid        primary key default gen_random_uuid(),
  plan_version_id  uuid        not null references billing_plan_versions (id) on delete restrict,
  interval         text        not null,
  currency         char(3)     not null,
  -- Minor units (paise, cents). bigint so a large amount can never overflow a 32-bit column.
  amount_minor     bigint      not null,
  created_at       timestamptz not null default now(),
  constraint billing_plan_prices_interval_valid check (interval in ('monthly', 'annual')),
  constraint billing_plan_prices_currency_shape check (currency ~ '^[A-Z]{3}$'),
  -- Allow-list. Adding a currency is a deliberate migration plus a contracts change.
  constraint billing_plan_prices_currency_supported check (currency in ('INR', 'USD')),
  constraint billing_plan_prices_amount_range
    check (amount_minor > 0 and amount_minor <= 100000000000),
  unique (plan_version_id, interval, currency)
);

-- ── Entitlements ────────────────────────────────────────────────────────────

create table billing_plan_entitlements (
  plan_version_id  uuid        not null references billing_plan_versions (id) on delete restrict,
  capability       text        not null,
  value_json       jsonb       not null,
  created_at       timestamptz not null default now(),
  primary key (plan_version_id, capability),
  constraint billing_plan_entitlements_capability_valid
    check (capability in ('workspace.max_count', 'ai.enabled', 'ai.allowed_models', 'ai.rpm_limit')),
  -- Shape per capability, so a malformed value cannot be stored even by a direct write.
  constraint billing_plan_entitlements_value_shape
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
    )
);

-- ── Provider plan map ───────────────────────────────────────────────────────

create table billing_provider_plans (
  price_id          uuid        primary key references billing_plan_prices (id) on delete restrict,
  provider          text        not null,
  provider_plan_id  text        not null,
  created_at        timestamptz not null default now(),
  constraint billing_provider_plans_provider_shape check (provider ~ '^[a-z][a-z0-9_-]{1,31}$'),
  constraint billing_provider_plans_plan_id_not_blank check (btrim(provider_plan_id) <> ''),
  unique (provider_plan_id)
);

comment on table billing_provider_plans is
  'Insert-only map from a price to the provider plan created for it. Never updated, so a price cannot be re-pointed.';

-- ── Permissions ─────────────────────────────────────────────────────────────

insert into permissions (key, scope, description) values
  ('tenant.billing.read',                 'tenant',   'Read the tenant plan catalogue, subscription and payment history'),
  ('tenant.billing.manage',               'tenant',   'Start checkout and cancel the tenant subscription'),
  ('platform.billing.plans.read',         'platform', 'Read the plan catalogue, including drafts'),
  ('platform.billing.plans.manage',       'platform', 'Create and edit draft plans, prices and entitlements; archive plans'),
  ('platform.billing.plans.publish',      'platform', 'Publish a draft plan version'),
  ('platform.billing.subscriptions.read', 'platform', 'Read subscriptions, webhook events and provider status across tenants'),
  ('platform.billing.subscriptions.manage', 'platform', 'Cancel a tenant subscription on behalf of support')
on conflict (key) do update
  set scope = excluded.scope,
      description = excluded.description;

insert into role_permissions (role_id, permission_key) values
  ('tenant_owner', 'tenant.billing.read'),
  ('tenant_owner', 'tenant.billing.manage'),
  ('tenant_admin', 'tenant.billing.read'),
  ('tenant_admin', 'tenant.billing.manage'),
  ('platform_super_admin', 'platform.billing.plans.read'),
  ('platform_super_admin', 'platform.billing.plans.manage'),
  ('platform_super_admin', 'platform.billing.plans.publish'),
  ('platform_super_admin', 'platform.billing.subscriptions.read'),
  ('platform_super_admin', 'platform.billing.subscriptions.manage'),
  ('platform_support_readonly', 'platform.billing.plans.read'),
  ('platform_support_readonly', 'platform.billing.subscriptions.read'),
  ('platform_operations', 'platform.billing.subscriptions.read')
on conflict do nothing;

-- ── Row-level security ──────────────────────────────────────────────────────

alter table billing_plans              enable row level security;
alter table billing_plan_versions      enable row level security;
alter table billing_plan_prices        enable row level security;
alter table billing_plan_entitlements  enable row level security;
alter table billing_provider_plans     enable row level security;

alter table billing_plans              force row level security;
alter table billing_plan_versions      force row level security;
alter table billing_plan_prices        force row level security;
alter table billing_plan_entitlements  force row level security;
alter table billing_provider_plans     force row level security;

-- Plans: the request path sees only plans that are offered. Staff manage the plan row itself (status
-- changes such as archive), which carries no purchasable content.
create policy billing_plans_select_staff on billing_plans
  for select using (app_is_platform_staff());
create policy billing_plans_select_active on billing_plans
  for select using (status = 'active');
create policy billing_plans_insert_staff on billing_plans
  for insert with check (app_is_platform_staff());
create policy billing_plans_update_staff on billing_plans
  for update using (app_is_platform_staff()) with check (app_is_platform_staff());

-- Versions: the request path reads published versions of active plans only. Staff may update a version
-- only while it is a draft (USING is checked against the existing row), so the draft -> published
-- transition is allowed and every later change to a published row is not.
create policy billing_plan_versions_select_staff on billing_plan_versions
  for select using (app_is_platform_staff());
create policy billing_plan_versions_select_published on billing_plan_versions
  for select using (
    status = 'published'
    and exists (
      select 1 from billing_plans p
      where p.id = billing_plan_versions.plan_id and p.status = 'active'
    )
  );
create policy billing_plan_versions_insert_staff on billing_plan_versions
  for insert with check (app_is_platform_staff() and status = 'draft');
create policy billing_plan_versions_update_draft on billing_plan_versions
  for update using (app_is_platform_staff() and status = 'draft')
  with check (app_is_platform_staff() and status in ('draft', 'published'));

-- Prices and entitlements: same rule, derived from the owning version.
create policy billing_plan_prices_select_staff on billing_plan_prices
  for select using (app_is_platform_staff());
create policy billing_plan_prices_select_published on billing_plan_prices
  for select using (
    exists (
      select 1 from billing_plan_versions v
      join billing_plans p on p.id = v.plan_id
      where v.id = billing_plan_prices.plan_version_id
        and v.status = 'published' and p.status = 'active'
    )
  );
create policy billing_plan_prices_insert_draft on billing_plan_prices
  for insert with check (
    app_is_platform_staff()
    and exists (
      select 1 from billing_plan_versions v
      where v.id = billing_plan_prices.plan_version_id and v.status = 'draft'
    )
  );
create policy billing_plan_prices_update_draft on billing_plan_prices
  for update using (
    app_is_platform_staff()
    and exists (
      select 1 from billing_plan_versions v
      where v.id = billing_plan_prices.plan_version_id and v.status = 'draft'
    )
  )
  with check (
    app_is_platform_staff()
    and exists (
      select 1 from billing_plan_versions v
      where v.id = billing_plan_prices.plan_version_id and v.status = 'draft'
    )
  );

create policy billing_plan_entitlements_select_staff on billing_plan_entitlements
  for select using (app_is_platform_staff());
create policy billing_plan_entitlements_select_published on billing_plan_entitlements
  for select using (
    exists (
      select 1 from billing_plan_versions v
      join billing_plans p on p.id = v.plan_id
      where v.id = billing_plan_entitlements.plan_version_id
        and v.status = 'published' and p.status = 'active'
    )
  );
create policy billing_plan_entitlements_insert_draft on billing_plan_entitlements
  for insert with check (
    app_is_platform_staff()
    and exists (
      select 1 from billing_plan_versions v
      where v.id = billing_plan_entitlements.plan_version_id and v.status = 'draft'
    )
  );
create policy billing_plan_entitlements_update_draft on billing_plan_entitlements
  for update using (
    app_is_platform_staff()
    and exists (
      select 1 from billing_plan_versions v
      where v.id = billing_plan_entitlements.plan_version_id and v.status = 'draft'
    )
  )
  with check (
    app_is_platform_staff()
    and exists (
      select 1 from billing_plan_versions v
      where v.id = billing_plan_entitlements.plan_version_id and v.status = 'draft'
    )
  );

-- Provider plan map: insert-only. Checkout creates the provider plan lazily from a tenant-scoped request,
-- so insert is allowed for staff or for a price that is currently purchasable. No update, no delete.
create policy billing_provider_plans_select_staff on billing_provider_plans
  for select using (app_is_platform_staff());
create policy billing_provider_plans_select_published on billing_provider_plans
  for select using (
    exists (
      select 1 from billing_plan_prices pr
      join billing_plan_versions v on v.id = pr.plan_version_id
      join billing_plans p on p.id = v.plan_id
      where pr.id = billing_provider_plans.price_id
        and v.status = 'published' and p.status = 'active'
    )
  );
create policy billing_provider_plans_insert on billing_provider_plans
  for insert with check (
    app_is_platform_staff()
    or exists (
      select 1 from billing_plan_prices pr
      join billing_plan_versions v on v.id = pr.plan_version_id
      join billing_plans p on p.id = v.plan_id
      where pr.id = billing_provider_plans.price_id
        and v.status = 'published' and p.status = 'active'
    )
  );
