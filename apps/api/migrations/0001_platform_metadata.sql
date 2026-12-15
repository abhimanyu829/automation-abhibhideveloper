-- Phase 1: minimal infrastructure metadata.
--
-- This migration deliberately does NOT create user, tenant, workspace, billing,
-- template, or usage tables. Those belong to their own phases, with their own
-- review, and creating them here would imply functionality that does not exist.
--
-- Purpose of this table:
--   * prove the migration pipeline end to end (version ordering, checksums,
--     transactional apply, idempotent re-run),
--   * give the readiness/backup/restore verification a real row to assert on.

create table if not exists platform_metadata (
  key        text        primary key,
  value      text        not null,
  updated_at timestamptz not null default now()
);

comment on table platform_metadata is
  'Phase 1 infrastructure metadata. Not a business table; holds platform boot markers only.';

insert into platform_metadata (key, value)
values ('schema_bootstrap', 'phase-1')
on conflict (key) do nothing;

insert into platform_metadata (key, value)
values ('platform_display_name', 'SaaS Platform (foundation)')
on conflict (key) do nothing;
