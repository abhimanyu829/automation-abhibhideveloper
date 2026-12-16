-- Phase 4: identity, tenancy, authorization and audit.
--
-- Boundaries this migration draws deliberately:
--   * SaaS-owned data only. No Activepieces table is referenced, and nothing here
--     may be written by the Activepieces deployment.
--   * `users`, sessions, one-time tokens, the role/permission catalogue and platform
--     staff are GLOBAL tables: they are not owned by a tenant and therefore carry no
--     tenant policy (see 0004 for the policy split).
--   * Everything a tenant owns carries `tenant_id` and is protected in 0004.
--   * A workspace can never be moved between tenants: (id, tenant_id) is unique so
--     memberships can reference the pair, not just the workspace.
--   * `audit_events` is append-only (enforced in 0004).
--   * `automation_environment_bindings` may only say "unassigned"/"not_provisioned".
--     A real Activepieces project is Phase 5 work and is not faked here.
--
-- Timestamps are UTC (`timestamptz`, server default now()). `updated_at` is written by
-- the application so a database default can never silently mask a missing update.

-- ── Identity ──────────────────────────────────────────────────────────────────────

create table users (
  id                  uuid        primary key default gen_random_uuid(),
  email_normalized    text        not null unique,
  email_display       text        not null,
  password_hash       text,
  password_algorithm  text,
  display_name        text,
  status              text        not null default 'pending_verification',
  email_verified_at   timestamptz,
  last_login_at       timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint users_email_is_normalized check (email_normalized = lower(btrim(email_normalized))),
  constraint users_email_display_not_blank check (btrim(email_display) <> ''),
  constraint users_email_shape check (email_normalized ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  constraint users_status_valid
    check (status in ('pending_verification', 'active', 'suspended', 'deletion_pending')),
  -- A password is either absent (no local credential) or a hash with a named algorithm.
  constraint users_password_complete
    check ((password_hash is null and password_algorithm is null)
        or (password_hash is not null and password_algorithm is not null))
);

comment on table users is
  'Global human identity. Not a member of anything until an explicit membership exists.';
comment on column users.email_normalized is
  'Deterministic identity key: lower-cased and trimmed. Uniqueness is enforced here.';

create table user_security (
  user_id                    uuid        primary key references users (id) on delete cascade,
  mfa_enabled                boolean     not null default false,
  mfa_confirmed_at           timestamptz,
  totp_secret_ciphertext     bytea,
  totp_secret_nonce          bytea,
  totp_secret_auth_tag       bytea,
  totp_secret_key_id         text,
  password_changed_at        timestamptz,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  -- MFA state and material must agree, so a half-written enrolment cannot grant access.
  constraint user_security_mfa_material_consistent check (
    (mfa_enabled = false and mfa_confirmed_at is null and totp_secret_ciphertext is null)
    or (mfa_enabled = true and mfa_confirmed_at is not null and totp_secret_ciphertext is not null
        and totp_secret_nonce is not null and totp_secret_auth_tag is not null
        and totp_secret_key_id is not null)
  )
);

comment on column user_security.totp_secret_ciphertext is
  'AES-256-GCM ciphertext of the TOTP seed. The plaintext seed is never stored or logged.';

create table mfa_recovery_codes (
  id          uuid        primary key default gen_random_uuid(),
  user_id     uuid        not null references users (id) on delete cascade,
  code_hash   text        not null unique,
  created_at  timestamptz not null default now(),
  consumed_at timestamptz
);

create index mfa_recovery_codes_user_active_idx
  on mfa_recovery_codes (user_id) where consumed_at is null;

-- ── Sessions and one-time tokens ──────────────────────────────────────────────────

create table auth_sessions (
  id                   uuid        primary key default gen_random_uuid(),
  user_id              uuid        not null references users (id) on delete cascade,
  -- Only a SHA-256 of the cookie secret is stored; the secret itself is never persisted.
  token_hash           text        not null unique,
  csrf_secret_hash     text        not null,
  -- 'primary' until MFA is satisfied for this session; then 'mfa'.
  auth_level           text        not null default 'primary',
  mfa_satisfied_at     timestamptz,
  created_at           timestamptz not null default now(),
  last_seen_at         timestamptz not null default now(),
  idle_expires_at      timestamptz not null,
  absolute_expires_at  timestamptz not null,
  revoked_at           timestamptz,
  revoked_reason       text,
  client_label         text,
  constraint auth_sessions_auth_level_valid check (auth_level in ('primary', 'mfa')),
  constraint auth_sessions_expiry_ordered check (idle_expires_at <= absolute_expires_at),
  constraint auth_sessions_revocation_complete
    check ((revoked_at is null and revoked_reason is null)
        or (revoked_at is not null and revoked_reason is not null))
);

create index auth_sessions_user_idx on auth_sessions (user_id) where revoked_at is null;
create index auth_sessions_idle_idx on auth_sessions (idle_expires_at) where revoked_at is null;

comment on column auth_sessions.token_hash is
  'SHA-256 of the opaque cookie secret. Rotating a session writes a new hash.';

create table email_verification_tokens (
  id           uuid        primary key default gen_random_uuid(),
  user_id      uuid        not null references users (id) on delete cascade,
  token_hash   text        not null unique,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  consumed_at  timestamptz,
  superseded_at timestamptz
);

create index email_verification_tokens_user_idx
  on email_verification_tokens (user_id) where consumed_at is null and superseded_at is null;

create table password_reset_tokens (
  id           uuid        primary key default gen_random_uuid(),
  user_id      uuid        not null references users (id) on delete cascade,
  token_hash   text        not null unique,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  consumed_at  timestamptz,
  superseded_at timestamptz
);

create index password_reset_tokens_user_idx
  on password_reset_tokens (user_id) where consumed_at is null and superseded_at is null;

-- ── Access catalogue (seeded in 0003, never customer-writable) ────────────────────

create table roles (
  id     text primary key,
  scope  text not null,
  label  text not null,
  constraint roles_scope_valid check (scope in ('tenant', 'workspace', 'platform')),
  constraint roles_id_shape check (id ~ '^[a-z][a-z0-9_]*$')
);

create table permissions (
  key           text primary key,
  scope         text not null,
  description   text not null,
  constraint permissions_scope_valid check (scope in ('tenant', 'workspace', 'platform', 'account')),
  constraint permissions_key_shape check (key ~ '^[a-z][a-z0-9_.]*$')
);

create table role_permissions (
  role_id        text not null references roles (id) on delete cascade,
  permission_key text not null references permissions (key) on delete cascade,
  primary key (role_id, permission_key)
);

-- ── Tenancy ───────────────────────────────────────────────────────────────────────

create table tenants (
  id          uuid        primary key default gen_random_uuid(),
  name        text        not null,
  slug        text        not null unique,
  status      text        not null default 'active',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  closed_at   timestamptz,
  constraint tenants_name_not_blank check (btrim(name) <> ''),
  constraint tenants_slug_normalized check (slug = lower(btrim(slug))),
  constraint tenants_slug_shape check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  constraint tenants_status_valid check (status in ('active', 'suspended', 'closed')),
  constraint tenants_closed_consistent check ((status = 'closed') = (closed_at is not null))
);

create table tenant_memberships (
  id          uuid        primary key default gen_random_uuid(),
  tenant_id   uuid        not null references tenants (id) on delete cascade,
  user_id     uuid        not null references users (id) on delete cascade,
  role_id     text        not null references roles (id),
  status      text        not null default 'active',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  -- One membership per user per tenant, ever. Re-invitation reuses the row.
  constraint tenant_memberships_unique unique (tenant_id, user_id),
  constraint tenant_memberships_status_valid check (status in ('active', 'suspended', 'removed'))
);

create index tenant_memberships_user_idx on tenant_memberships (user_id);
create index tenant_memberships_tenant_role_idx on tenant_memberships (tenant_id, role_id);

create table workspaces (
  id          uuid        primary key default gen_random_uuid(),
  tenant_id   uuid        not null references tenants (id) on delete cascade,
  name        text        not null,
  slug        text        not null,
  status      text        not null default 'active',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  archived_at timestamptz,
  constraint workspaces_name_not_blank check (btrim(name) <> ''),
  constraint workspaces_slug_normalized check (slug = lower(btrim(slug))),
  constraint workspaces_slug_shape check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  constraint workspaces_status_valid check (status in ('active', 'archived', 'suspended')),
  constraint workspaces_archived_consistent check ((status = 'archived') = (archived_at is not null)),
  -- Tenant-scoped slug uniqueness: two tenants may each own "automation".
  constraint workspaces_tenant_slug_unique unique (tenant_id, slug),
  -- Referenced by workspace_memberships so the (workspace, tenant) pair is a fact of
  -- the schema rather than a convention the service layer must remember.
  constraint workspaces_id_tenant_unique unique (id, tenant_id)
);

create index workspaces_tenant_idx on workspaces (tenant_id);

create table workspace_memberships (
  id           uuid        primary key default gen_random_uuid(),
  tenant_id    uuid        not null references tenants (id) on delete cascade,
  workspace_id uuid        not null,
  user_id      uuid        not null references users (id) on delete cascade,
  role_id      text        not null references roles (id),
  status       text        not null default 'active',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  constraint workspace_memberships_unique unique (workspace_id, user_id),
  constraint workspace_memberships_status_valid
    check (status in ('active', 'suspended', 'removed')),
  -- The workspace must belong to the same tenant as the membership.
  constraint workspace_memberships_workspace_in_tenant
    foreign key (workspace_id, tenant_id) references workspaces (id, tenant_id) on delete cascade
);

create index workspace_memberships_user_idx on workspace_memberships (user_id);
create index workspace_memberships_tenant_user_idx on workspace_memberships (tenant_id, user_id);

create table invitations (
  id                uuid        primary key default gen_random_uuid(),
  tenant_id         uuid        not null references tenants (id) on delete cascade,
  workspace_id      uuid,
  scope             text        not null,
  email_normalized  text        not null,
  role_id           text        not null references roles (id),
  token_hash        text        not null unique,
  status            text        not null default 'pending',
  invited_by        uuid        not null references users (id),
  created_at        timestamptz not null default now(),
  expires_at        timestamptz not null,
  consumed_at       timestamptz,
  revoked_at        timestamptz,
  constraint invitations_scope_valid check (scope in ('tenant', 'workspace')),
  constraint invitations_status_valid check (status in ('pending', 'accepted', 'revoked', 'expired')),
  constraint invitations_email_normalized
    check (email_normalized = lower(btrim(email_normalized))),
  -- A tenant-scope invitation names no workspace; a workspace-scope invitation must.
  constraint invitations_scope_shape
    check ((scope = 'tenant' and workspace_id is null) or (scope = 'workspace' and workspace_id is not null)),
  constraint invitations_terminal_consistent
    check ((status = 'accepted') = (consumed_at is not null)),
  constraint invitations_workspace_in_tenant
    foreign key (workspace_id, tenant_id) references workspaces (id, tenant_id) on delete cascade
);

create index invitations_tenant_idx on invitations (tenant_id, status);
create index invitations_email_idx on invitations (email_normalized, status);
create index invitations_expiry_idx on invitations (expires_at) where status = 'pending';

-- ── Platform staff (separate authority namespace) ─────────────────────────────────

create table platform_staff_memberships (
  user_id     uuid        primary key references users (id) on delete cascade,
  role_id     text        not null references roles (id),
  status      text        not null default 'active',
  granted_by  uuid        references users (id),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint platform_staff_status_valid check (status in ('active', 'revoked'))
);

-- ── Audit (append-only; enforced by policy and trigger in 0004) ───────────────────

create table audit_events (
  id          uuid        primary key default gen_random_uuid(),
  occurred_at timestamptz not null default now(),
  actor_type  text        not null,
  actor_id    uuid,
  tenant_id   uuid,
  workspace_id uuid,
  action      text        not null,
  target_type text,
  target_id   text,
  outcome     text        not null,
  request_id  text,
  metadata    jsonb       not null default '{}'::jsonb,
  constraint audit_events_actor_type_valid
    check (actor_type in ('user', 'platform_staff', 'system')),
  constraint audit_events_outcome_valid check (outcome in ('success', 'denied', 'failure')),
  constraint audit_events_request_id_shape
    check (request_id is null or request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  -- No secret material may be stored here, whatever the caller believes.
  constraint audit_events_metadata_is_object check (jsonb_typeof(metadata) = 'object')
);

create index audit_events_tenant_time_idx on audit_events (tenant_id, occurred_at desc);
create index audit_events_time_idx on audit_events (occurred_at desc);
create index audit_events_actor_time_idx on audit_events (actor_id, occurred_at desc);

comment on table audit_events is
  'Append-only security record. Never contains passwords, tokens, MFA seeds or recovery codes.';

-- ── Future automation binding (contract only; nothing here is provisioned) ────────

create table automation_environment_bindings (
  id                   uuid        primary key default gen_random_uuid(),
  tenant_id            uuid        not null references tenants (id) on delete cascade,
  workspace_id         uuid        not null,
  provider             text        not null default 'activepieces',
  state                text        not null default 'unassigned',
  external_project_ref text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint automation_bindings_workspace_unique unique (workspace_id),
  constraint automation_bindings_state_valid check (state in ('unassigned', 'not_provisioned')),
  constraint automation_bindings_workspace_in_tenant
    foreign key (workspace_id, tenant_id) references workspaces (id, tenant_id) on delete cascade,
  -- An unprovisioned binding can never carry a project identifier, real or invented.
  constraint automation_bindings_no_ref_until_provisioned
    check (state in ('unassigned', 'not_provisioned') and external_project_ref is null)
);

comment on table automation_environment_bindings is
  'Phase 5 contract boundary. Phase 4 records only that a workspace has no automation environment yet.';
