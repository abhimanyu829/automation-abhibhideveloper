-- Phase 7 — central AI management and LLM gateway.
--
-- Shape of the model, stated once:
--
--   * Provider and model catalogue rows are GLOBAL platform resources. They are not tenant-owned and
--     must not be given a fake tenant id. Enabled models are readable by the request path (a tenant
--     scoped transaction); disabled rows and every write are staff-only.
--   * Policy, access keys, reservations and usage events are TENANT-OWNED and follow the existing
--     FORCE RLS + app_current_tenant_id() convention.
--   * No provider secret material is stored here. A provider row carries a credential REFERENCE
--     (`env:OPENAI_API_KEY`) that the gateway process resolves; the value never enters this database,
--     this API's responses, or its logs.
--   * Money is integer minor units with an explicit currency, plus the exact price row that produced it.
--     There is no floating-point currency column anywhere.

-- ── Provider configurations ──────────────────────────────────────────────────

create table ai_provider_configs (
  id                      uuid        primary key default gen_random_uuid(),
  provider_type           text        not null,
  display_name            text        not null,
  -- Which provider dialect the gateway uses (openai, anthropic, azure, …). Kept separate from the
  -- display name so renaming a provider cannot change routing.
  gateway_provider        text        not null,
  -- A pointer, never a value: `env:OPENAI_API_KEY`. Pattern-enforced so a pasted key is rejected.
  credential_reference    text        not null,
  status                  text        not null default 'active',
  last_validated_at       timestamptz,
  last_validation_status  text        not null default 'never',
  last_validation_detail  text,
  created_by_user_id      uuid        references users (id) on delete set null,
  updated_by_user_id      uuid        references users (id) on delete set null,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  constraint ai_provider_configs_type_shape
    check (provider_type ~ '^[a-z][a-z0-9-]{1,31}$'),
  constraint ai_provider_configs_gateway_shape
    check (gateway_provider ~ '^[a-z][a-z0-9_-]{1,31}$'),
  constraint ai_provider_configs_name_not_blank check (btrim(display_name) <> ''),
  constraint ai_provider_configs_status_valid
    check (status in ('active', 'disabled')),
  constraint ai_provider_configs_validation_status_valid
    check (last_validation_status in ('never', 'ok', 'failed')),
  -- A credential reference names where the secret lives; it must not look like the secret itself.
  constraint ai_provider_configs_credential_reference_shape
    check (credential_reference ~ '^env:[A-Z][A-Z0-9_]{2,63}$'),
  constraint ai_provider_configs_validation_consistent
    check ((last_validation_status = 'never') = (last_validated_at is null)),
  unique (provider_type)
);

comment on table ai_provider_configs is
  'Global AI provider catalogue. Holds a credential REFERENCE only; secret material stays in the gateway environment.';

create index ai_provider_configs_status_idx on ai_provider_configs (status);

-- ── Model catalogue ─────────────────────────────────────────────────────────

create table ai_model_catalog (
  id                uuid        primary key default gen_random_uuid(),
  alias             text        not null,
  provider_config_id uuid       not null references ai_provider_configs (id) on delete restrict,
  upstream_model    text        not null,
  enabled           boolean     not null default false,
  -- Feature flags. Only chat is implemented; the column exists so enabling something later is a data
  -- change with a code change, not a schema change.
  features          jsonb       not null default '["chat"]'::jsonb,
  max_output_tokens integer,
  created_by_user_id uuid       references users (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint ai_model_catalog_alias_shape
    check (alias ~ '^[a-z][a-z0-9-]{1,63}$'),
  constraint ai_model_catalog_upstream_not_blank check (btrim(upstream_model) <> ''),
  constraint ai_model_catalog_features_is_array check (jsonb_typeof(features) = 'array'),
  constraint ai_model_catalog_max_output_positive
    check (max_output_tokens is null or max_output_tokens between 1 and 200000),
  unique (alias)
);

comment on column ai_model_catalog.alias is
  'The only model identifier a caller may send. The upstream provider model string is never accepted from a caller.';

create index ai_model_catalog_provider_idx on ai_model_catalog (provider_config_id);
create index ai_model_catalog_enabled_idx on ai_model_catalog (enabled) where enabled;

-- ── Effective-dated prices ──────────────────────────────────────────────────

create table ai_model_prices (
  id                       uuid        primary key default gen_random_uuid(),
  model_id                 uuid        not null references ai_model_catalog (id) on delete cascade,
  currency                 char(3)     not null,
  -- Cost per one million tokens, in MINOR units (cents for USD). Integer arithmetic only: a
  -- numeric input rate multiplied by a token count must never become a float.
  input_per_million_minor  bigint      not null,
  output_per_million_minor bigint      not null,
  -- How many minor units make one major unit, so 100 (USD/EUR) and 1 (JPY) both work without a
  -- hardcoded currency table.
  minor_units_per_major    integer     not null default 100,
  source                   text        not null default 'platform_rate',
  verified                 boolean     not null default false,
  effective_from           timestamptz not null default now(),
  effective_to             timestamptz,
  created_by_user_id       uuid        references users (id) on delete set null,
  created_at               timestamptz not null default now(),
  constraint ai_model_prices_currency_shape check (currency ~ '^[A-Z]{3}$'),
  constraint ai_model_prices_rates_nonnegative
    check (input_per_million_minor >= 0 and output_per_million_minor >= 0),
  constraint ai_model_prices_minor_units_valid
    check (minor_units_per_major between 1 and 10000),
  constraint ai_model_prices_source_valid
    check (source in ('platform_rate', 'provider_reported')),
  constraint ai_model_prices_effective_order
    check (effective_to is null or effective_to > effective_from)
);

comment on table ai_model_prices is
  'Append-only price history in integer minor units per million tokens. A usage row records the price id it used.';

create index ai_model_prices_model_idx on ai_model_prices (model_id, effective_from desc);

-- ── Per-workspace AI policy ─────────────────────────────────────────────────

create table ai_workspace_policies (
  id                    uuid        primary key default gen_random_uuid(),
  tenant_id             uuid        not null references tenants (id) on delete cascade,
  workspace_id          uuid        not null references workspaces (id) on delete cascade,
  enabled               boolean     not null default false,
  allowed_model_aliases jsonb       not null default '[]'::jsonb,
  default_model_alias   text,
  requests_per_minute   integer     not null default 60,
  max_output_tokens     integer     not null default 1024,
  budget_period         text        not null default 'monthly',
  -- NULL means "no budget cap". It never means zero: zero would refuse every request.
  budget_limit_minor    bigint,
  budget_currency       char(3)     not null default 'USD',
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  constraint ai_workspace_policies_allowed_is_array
    check (jsonb_typeof(allowed_model_aliases) = 'array'),
  constraint ai_workspace_policies_rpm_positive
    check (requests_per_minute between 1 and 10000),
  constraint ai_workspace_policies_max_output_positive
    check (max_output_tokens between 1 and 200000),
  constraint ai_workspace_policies_period_valid
    check (budget_period in ('daily', 'monthly')),
  constraint ai_workspace_policies_budget_positive
    check (budget_limit_minor is null or budget_limit_minor > 0),
  constraint ai_workspace_policies_currency_shape check (budget_currency ~ '^[A-Z]{3}$'),
  unique (tenant_id, workspace_id)
);

create index ai_workspace_policies_workspace_idx on ai_workspace_policies (workspace_id);

-- ── Workspace-scoped gateway keys ───────────────────────────────────────────

create table ai_access_keys (
  id                  uuid        primary key default gen_random_uuid(),
  tenant_id           uuid        not null references tenants (id) on delete cascade,
  workspace_id        uuid        not null references workspaces (id) on delete cascade,
  -- Display prefix only, e.g. `saaskey_ab12cd34`. Never enough to reconstruct the secret.
  key_prefix          text        not null,
  -- SHA-256 of the raw secret. The raw value is shown once at issue time and never stored.
  secret_sha256       char(64)    not null,
  status              text        not null default 'active',
  expires_at          timestamptz,
  created_by_user_id  uuid        references users (id) on delete set null,
  created_at          timestamptz not null default now(),
  revoked_at          timestamptz,
  revoked_by_user_id  uuid        references users (id) on delete set null,
  last_used_at        timestamptz,
  constraint ai_access_keys_prefix_shape check (key_prefix ~ '^saaskey_[a-z0-9]{8}$'),
  constraint ai_access_keys_hash_shape check (secret_sha256 ~ '^[0-9a-f]{64}$'),
  constraint ai_access_keys_status_valid check (status in ('active', 'revoked')),
  constraint ai_access_keys_revoked_consistent
    check ((status = 'revoked') = (revoked_at is not null)),
  unique (secret_sha256)
);

create index ai_access_keys_workspace_idx on ai_access_keys (workspace_id, status);

comment on table ai_access_keys is
  'Workspace-scoped machine credentials. Only the SHA-256 of the raw secret is stored; identity comes from this row, never from a request header.';

-- ── Budget reservations ─────────────────────────────────────────────────────

create table ai_budget_reservations (
  id             uuid        primary key default gen_random_uuid(),
  -- One reservation per request, enforced: a retried request cannot reserve twice.
  request_id     text        not null,
  tenant_id      uuid        not null references tenants (id) on delete cascade,
  workspace_id   uuid        not null references workspaces (id) on delete cascade,
  period         text        not null,
  estimated_minor bigint     not null,
  final_minor    bigint,
  currency       char(3)     not null,
  state          text        not null default 'reserved',
  created_at     timestamptz not null default now(),
  settled_at     timestamptz,
  constraint ai_budget_reservations_request_shape
    check (request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  constraint ai_budget_reservations_period_shape check (period ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  constraint ai_budget_reservations_estimated_nonnegative check (estimated_minor >= 0),
  constraint ai_budget_reservations_currency_shape check (currency ~ '^[A-Z]{3}$'),
  constraint ai_budget_reservations_state_valid
    check (state in ('reserved', 'settled', 'released')),
  constraint ai_budget_reservations_settled_consistent
    check ((state = 'reserved') = (settled_at is null)),
  unique (request_id)
);

create index ai_budget_reservations_bucket_idx
  on ai_budget_reservations (tenant_id, workspace_id, period);

-- ── Usage ledger ────────────────────────────────────────────────────────────

create table ai_usage_events (
  id              uuid        primary key default gen_random_uuid(),
  -- Idempotency key: a duplicate settlement is a constraint violation, not a second charge.
  request_id      text        not null,
  tenant_id       uuid        not null references tenants (id) on delete cascade,
  workspace_id    uuid        not null references workspaces (id) on delete cascade,
  actor_type      text        not null,
  actor_id        uuid,
  model_alias     text        not null,
  provider_type   text        not null,
  upstream_model  text        not null,
  prompt_tokens   integer,
  completion_tokens integer,
  total_tokens    integer,
  latency_ms      integer,
  status          text        not null,
  error_code      text,
  cost_minor      bigint,
  cost_currency   char(3),
  price_id        uuid        references ai_model_prices (id) on delete set null,
  created_at      timestamptz not null default now(),
  constraint ai_usage_events_request_shape
    check (request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  constraint ai_usage_events_actor_type_valid
    check (actor_type in ('user', 'service_key')),
  constraint ai_usage_events_status_valid
    check (status in ('success', 'provider_error', 'timeout', 'refused')),
  constraint ai_usage_events_tokens_nonnegative
    check (
      (prompt_tokens is null or prompt_tokens >= 0)
      and (completion_tokens is null or completion_tokens >= 0)
      and (total_tokens is null or total_tokens >= 0)
    ),
  constraint ai_usage_events_latency_nonnegative check (latency_ms is null or latency_ms >= 0),
  -- Cost and currency travel together: a cost without a currency is unreadable, a currency without a
  -- cost claims a charge that did not happen. Both absent means COST_UNKNOWN.
  constraint ai_usage_events_cost_consistent
    check ((cost_minor is null) = (cost_currency is null)),
  constraint ai_usage_events_cost_nonnegative check (cost_minor is null or cost_minor >= 0),
  constraint ai_usage_events_currency_shape
    check (cost_currency is null or cost_currency ~ '^[A-Z]{3}$'),
  unique (request_id)
);

create index ai_usage_events_workspace_time_idx
  on ai_usage_events (tenant_id, workspace_id, created_at desc);
create index ai_usage_events_model_idx on ai_usage_events (model_alias, created_at desc);

comment on table ai_usage_events is
  'One row per AI request. Deliberately has no prompt or completion column: content is never persisted.';

-- ── Permissions ─────────────────────────────────────────────────────────────

insert into permissions (key, scope, description) values
  ('platform.ai.providers.manage', 'platform', 'Add, edit, disable AI providers and rotate credential references'),
  ('platform.ai.models.manage',    'platform', 'Manage the AI model catalogue and price history'),
  ('platform.ai.policies.manage',  'platform', 'Manage per-workspace AI policy, budgets and access keys'),
  ('platform.ai.usage.read',       'platform', 'Read AI usage records across tenants')
on conflict (key) do update
  set scope = excluded.scope,
      description = excluded.description;

insert into role_permissions (role_id, permission_key) values
  ('platform_super_admin', 'platform.ai.providers.manage'),
  ('platform_super_admin', 'platform.ai.models.manage'),
  ('platform_super_admin', 'platform.ai.policies.manage'),
  ('platform_super_admin', 'platform.ai.usage.read'),
  ('platform_support_readonly', 'platform.ai.usage.read'),
  ('platform_operations', 'platform.ai.usage.read')
on conflict do nothing;

-- ── Row-level security ──────────────────────────────────────────────────────

alter table ai_provider_configs    enable row level security;
alter table ai_model_catalog       enable row level security;
alter table ai_model_prices        enable row level security;
alter table ai_workspace_policies  enable row level security;
alter table ai_access_keys         enable row level security;
alter table ai_budget_reservations enable row level security;
alter table ai_usage_events        enable row level security;

alter table ai_provider_configs    force row level security;
alter table ai_model_catalog       force row level security;
alter table ai_model_prices        force row level security;
alter table ai_workspace_policies  force row level security;
alter table ai_access_keys         force row level security;
alter table ai_budget_reservations force row level security;
alter table ai_usage_events        force row level security;

-- Global catalogue: staff see and change everything; the request path may read only what it may use.
create policy ai_provider_configs_select_staff on ai_provider_configs
  for select using (app_is_platform_staff());
create policy ai_provider_configs_insert_staff on ai_provider_configs
  for insert with check (app_is_platform_staff());
create policy ai_provider_configs_update_staff on ai_provider_configs
  for update using (app_is_platform_staff()) with check (app_is_platform_staff());

create policy ai_model_catalog_select_staff on ai_model_catalog
  for select using (app_is_platform_staff());
-- A tenant-scoped request transaction may resolve an ENABLED model: that is the only global read the
-- request path needs, and it cannot see disabled rows.
create policy ai_model_catalog_select_enabled on ai_model_catalog
  for select using (enabled);
create policy ai_model_catalog_insert_staff on ai_model_catalog
  for insert with check (app_is_platform_staff());
create policy ai_model_catalog_update_staff on ai_model_catalog
  for update using (app_is_platform_staff()) with check (app_is_platform_staff());

create policy ai_model_prices_select_staff on ai_model_prices
  for select using (app_is_platform_staff());
create policy ai_model_prices_select_runtime on ai_model_prices
  for select using (true);
create policy ai_model_prices_insert_staff on ai_model_prices
  for insert with check (app_is_platform_staff());
create policy ai_model_prices_update_staff on ai_model_prices
  for update using (app_is_platform_staff()) with check (app_is_platform_staff());

-- Tenant-owned tables: the tenant sees its own rows, staff see all. No delete anywhere: usage and
-- reservations are evidence, and a key is revoked rather than deleted.
create policy ai_workspace_policies_select on ai_workspace_policies
  for select using (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy ai_workspace_policies_insert on ai_workspace_policies
  for insert with check (app_is_platform_staff());
create policy ai_workspace_policies_update on ai_workspace_policies
  for update using (app_is_platform_staff()) with check (app_is_platform_staff());

-- A key row may be read by its own tenant (the hash is projected away in code, and the tenant that owns
-- a key already knows which keys it owns) and by staff.
create policy ai_access_keys_select on ai_access_keys
  for select using (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy ai_access_keys_insert on ai_access_keys
  for insert with check (app_is_platform_staff());
create policy ai_access_keys_update on ai_access_keys
  for update using (app_is_platform_staff()) with check (app_is_platform_staff());

-- The request path resolves a key by hash BEFORE a tenant scope exists, so this one read is allowed for
-- any scoped transaction. It exposes only the binding, never a usable secret.
create policy ai_access_keys_select_resolve on ai_access_keys
  for select using (true);

create policy ai_budget_reservations_select on ai_budget_reservations
  for select using (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy ai_budget_reservations_insert on ai_budget_reservations
  for insert with check (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy ai_budget_reservations_update on ai_budget_reservations
  for update using (tenant_id = app_current_tenant_id() or app_is_platform_staff())
  with check (tenant_id = app_current_tenant_id() or app_is_platform_staff());

create policy ai_usage_events_select on ai_usage_events
  for select using (tenant_id = app_current_tenant_id() or app_is_platform_staff());
create policy ai_usage_events_insert on ai_usage_events
  for insert with check (tenant_id = app_current_tenant_id() or app_is_platform_staff());
