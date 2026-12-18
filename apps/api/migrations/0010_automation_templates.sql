-- Phase 6 — the admin-controlled automation template marketplace.
--
-- What this migration is
-- ----------------------
-- One *global* catalogue (the platform owns it; no tenant owns a template) plus an append-only
-- version table. It is deliberately small: two tables, a few checks, and the policies that decide
-- who may see what. There is no taxonomy service, no category table, and no search index beyond
-- what PostgreSQL does by default.
--
-- Three invariants are enforced by the database rather than by a service guard, because a service
-- guard is a promise and a constraint is a fact:
--
--   1. `automation_templates.published_version_id` may only point at a version *of its own
--      template* (composite foreign key). A publishing bug cannot make a template advertise
--      another template's package.
--   2. A published row must carry a published version and a publish timestamp.
--   3. A stored version is immutable: `automation_template_versions` has INSERT and SELECT
--      policies but **no UPDATE and no DELETE policy**, so under FORCE ROW LEVEL SECURITY an
--      update affects zero rows. Updating a template means adding a version, which is exactly the
--      rule the brief states and the reason the "new version required" answer is not merely
--      polite.
--
-- Why the catalogue is not tenant-scoped
-- --------------------------------------
-- Templates are platform resources. Attaching a fake tenant id to satisfy the Phase 4 policies
-- would corrupt the isolation model that Phase 4 exists to protect, so instead the policies use
-- `app_is_platform_staff()` (migration 0005) for writes and a published-only rule for reads.
-- Customer transactions run with `tenant_id` NULL — the supported non-tenant scope — and can only
-- ever read published rows because of the policy below, not because a query happens to filter.
--
-- Column-level privacy is *not* claimed here. Row-level security decides rows, not columns, so the
-- storage object key is kept off the customer surface by explicit projection in the repository
-- layer and an allowlist mapper, and a test asserts that no customer response can carry it.

-- ── Permissions ──────────────────────────────────────────────────────────────

insert into permissions (key, scope, description) values
  ('platform.templates.read',         'platform', 'Read the template catalogue, including drafts'),
  ('platform.templates.draft.manage', 'platform', 'Create templates, upload package versions, and edit draft metadata'),
  ('platform.templates.publish',      'platform', 'Publish, unpublish, and archive templates')
on conflict (key) do update
  set scope = excluded.scope,
      description = excluded.description;

-- Draft management and publishing are separate grants on purpose: the brief asks for the split
-- wherever the existing catalogue can express it, and this catalogue can. A support engineer can
-- read the catalogue without being able to change what customers see.
insert into role_permissions (role_id, permission_key) values
  ('platform_super_admin',      'platform.templates.read'),
  ('platform_super_admin',      'platform.templates.draft.manage'),
  ('platform_super_admin',      'platform.templates.publish'),
  ('platform_support_readonly', 'platform.templates.read'),
  ('platform_operations',       'platform.templates.read')
on conflict do nothing;

-- ── Catalogue ───────────────────────────────────────────────────────────────

create table automation_templates (
  id                   uuid        primary key,
  slug                 text        not null,
  name                 text        not null,
  summary              text        not null,
  description          text        not null default '',
  category             text        not null,
  tags                 jsonb       not null default '[]'::jsonb,
  status               text        not null default 'draft',
  published_version_id uuid,

  -- Pricing is *display metadata only* in Phase 6 (brief §10). Billing is Phase 8; nothing reads
  -- these columns to decide an entitlement.
  pricing_type         text        not null default 'free',
  pricing_amount       numeric(12, 2),
  pricing_currency     char(3),
  pricing_note         text,

  created_by_staff_id  uuid        not null references users (id),
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  published_at         timestamptz,
  archived_at          timestamptz,

  -- Slug is the customer-facing address, so its shape is fixed and it is unique across the whole
  -- catalogue: two templates cannot answer for one URL.
  constraint automation_templates_slug_shape
    check (slug ~ '^[a-z0-9][a-z0-9-]{2,63}$'),
  constraint automation_templates_slug_unique
    unique (slug),

  constraint automation_templates_name_length
    check (char_length(name) between 3 and 120),
  constraint automation_templates_summary_length
    check (char_length(summary) between 10 and 280),
  constraint automation_templates_description_length
    check (char_length(description) <= 8000),
  constraint automation_templates_category_shape
    check (category ~ '^[a-z][a-z0-9-]{1,31}$'),
  constraint automation_templates_tags_shape
    check (jsonb_typeof(tags) = 'array' and jsonb_array_length(tags) <= 20),

  -- Four lifecycle states, no others. `in_review` is the state a draft returns to when it is
  -- unpublished, so a former publication leaves a visible trace rather than a silent revert.
  constraint automation_templates_status_valid
    check (status in ('draft', 'in_review', 'published', 'archived')),

  -- Published means: a version was chosen and the moment was recorded.
  constraint automation_templates_published_complete
    check (status <> 'published' or (published_version_id is not null and published_at is not null)),

  constraint automation_templates_pricing_type_valid
    check (pricing_type in ('free', 'included', 'paid', 'custom')),
  constraint automation_templates_pricing_amount_valid
    check (pricing_amount is null or (pricing_amount >= 0 and pricing_type = 'paid')),
  constraint automation_templates_pricing_currency_valid
    check (pricing_currency is null or pricing_currency ~ '^[A-Z]{3}$')
);

comment on table automation_templates is
  'Global platform-owned automation template catalogue. Customers read published rows only; platform staff with platform.templates.* permissions administer them. Never tenant-owned.';
comment on column automation_templates.pricing_type is
  'Display metadata only in Phase 6. Phase 8 owns billing and entitlement enforcement.';

create table automation_template_versions (
  id                       uuid        primary key,
  template_id              uuid        not null references automation_templates (id) on delete restrict,
  version                  text        not null,
  package_schema_version   integer     not null default 1,
  activepieces_min_version text        not null,
  activepieces_max_version text,
  required_pieces          jsonb       not null default '[]'::jsonb,
  setup_instructions       jsonb       not null default '[]'::jsonb,

  -- Private object key. Never returned by a customer endpoint; see the column-privacy note above.
  storage_object_key       text        not null,
  sha256_checksum          char(64)    not null,
  compressed_size_bytes    bigint      not null,

  validation_status        text        not null,
  validation_summary       jsonb       not null default '[]'::jsonb,
  workflow_format_status   text        not null,

  created_by_staff_id      uuid        not null references users (id),
  created_at               timestamptz not null default now(),

  constraint automation_template_versions_semver
    check (version ~ '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'),
  constraint automation_template_versions_schema_version
    check (package_schema_version = 1),
  constraint automation_template_versions_checksum_shape
    check (sha256_checksum ~ '^[0-9a-f]{64}$'),
  constraint automation_template_versions_size_positive
    check (compressed_size_bytes > 0),
  constraint automation_template_versions_validation_status_valid
    check (validation_status in ('valid', 'valid_with_warnings', 'invalid', 'compatibility_unverified')),
  constraint automation_template_versions_workflow_format_valid
    check (workflow_format_status in ('verified', 'unverified', 'incompatible')),
  constraint automation_template_versions_pieces_shape
    check (jsonb_typeof(required_pieces) = 'array' and jsonb_array_length(required_pieces) <= 50),
  constraint automation_template_versions_instructions_shape
    check (jsonb_typeof(setup_instructions) = 'array' and jsonb_array_length(setup_instructions) <= 30),

  -- Immutable identity of a stored package: one row per version string per template, and one row
  -- per stored object.
  constraint automation_template_versions_version_unique
    unique (template_id, version),
  constraint automation_template_versions_object_unique
    unique (storage_object_key),

  -- Referenced by the composite foreign key below, which is what makes the published pointer
  -- provably local to its template.
  constraint automation_template_versions_id_template_unique
    unique (id, template_id)
);

comment on table automation_template_versions is
  'Append-only stored packages. No UPDATE or DELETE policy exists, so FORCE ROW LEVEL SECURITY makes an edit affect zero rows: changing a template means adding a version.';

alter table automation_templates
  add constraint automation_templates_published_version_fk
  foreign key (published_version_id, id)
  references automation_template_versions (id, template_id);

-- ── Indexes for the queries the API actually makes ──────────────────────────

create index automation_templates_status_published_idx
  on automation_templates (status, published_at desc, id);
create index automation_templates_category_idx
  on automation_templates (category, status);
create index automation_templates_updated_idx
  on automation_templates (updated_at desc, id);
create index automation_templates_tags_idx
  on automation_templates using gin (tags jsonb_path_ops);
create index automation_template_versions_template_idx
  on automation_template_versions (template_id, created_at desc);

-- ── Row-level security ──────────────────────────────────────────────────────

alter table automation_templates enable row level security;
alter table automation_templates force row level security;

-- A customer reads published catalogue rows, and only while a user context is set. The
-- `app_current_user_id()` clause is not ceremony: without it, a connection that lost its scope
-- would still read the published catalogue, and "no context" must match nothing.
create policy automation_templates_select_published on automation_templates
  for select using (status = 'published' and app_current_user_id() is not null);

-- Staff read the whole catalogue, drafts included. `app_is_platform_staff()` reads
-- `platform_staff_memberships`, whose write access the runtime role does not hold, so a process
-- cannot grant itself this.
create policy automation_templates_select_staff on automation_templates
  for select using (app_is_platform_staff());

create policy automation_templates_insert_staff on automation_templates
  for insert with check (app_is_platform_staff());

create policy automation_templates_update_staff on automation_templates
  for update using (app_is_platform_staff())
  with check (app_is_platform_staff());

-- No DELETE policy: a template is archived, never deleted, so customer-visible history survives.

alter table automation_template_versions enable row level security;
alter table automation_template_versions force row level security;

create policy automation_template_versions_select_staff on automation_template_versions
  for select using (app_is_platform_staff());

-- A customer sees the version their catalogue entry currently publishes — and no other. Older
-- versions stay readable to staff only, because a superseded package is not a customer artefact.
create policy automation_template_versions_select_published on automation_template_versions
  for select using (
    app_current_user_id() is not null
    and exists (
      select 1
      from automation_templates t
      where t.id = automation_template_versions.template_id
        and t.status = 'published'
        and t.published_version_id = automation_template_versions.id
    )
  );

create policy automation_template_versions_insert_staff on automation_template_versions
  for insert with check (app_is_platform_staff());

-- Deliberately absent: UPDATE and DELETE policies. That absence *is* immutability.
