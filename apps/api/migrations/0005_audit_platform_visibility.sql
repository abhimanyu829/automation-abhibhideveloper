-- Phase 4 / Stage 3b: platform-level visibility of tenant-less security events.
--
-- Why this migration exists
-- -------------------------
-- Migration 0004 gave `audit_events` two audiences: a tenant (rows carrying its id) and
-- the account itself (tenant-less rows whose `actor_id` is the reader). Neither covers a
-- refused authentication attempt against an account that does not exist, or an event the
-- platform recorded on its own behalf (`actor_type = 'system'`, `actor_id` NULL). Under
-- the 0004 policies such a row was write-only: nobody could read it, so an investigation
-- could not see a brute-force wave at all.
--
-- The fix is deliberately narrow. Platform staff are the only audience for tenant-less
-- rows they do not own, and they are identified by an active row in
-- `platform_staff_memberships` — the same table whose write access was revoked from the
-- runtime role in 0004, so an API process cannot grant itself this visibility.
--
-- What this migration does NOT do
--   * It does not widen tenant-scoped visibility. A platform staff member reading a
--     tenant's own events still needs that tenant as its context; the new policy adds
--     rows where `tenant_id is null` only.
--   * It does not allow platform staff to read tenant rows across tenants without
--     context. That is a support-tooling decision for a later phase and needs its own
--     justification and its own explicit grant.

-- ── Is the current transaction acting as platform staff? ──────────────────────

create function app_is_platform_staff() returns boolean
  language sql
  stable
  security definer
  set search_path = pg_catalog, public
  as $$
    select exists (
      select 1
      from public.platform_staff_memberships m
      where m.user_id = public.app_current_user_id()
        and m.status = 'active'
    )
  $$;

comment on function app_is_platform_staff() is
  'True when the current app.user_id holds an active platform staff membership. SECURITY DEFINER so the reader does not need SELECT on the membership table, which 0004 revokes.';

revoke all on function app_is_platform_staff() from public;
grant execute on function app_is_platform_staff() to public;

-- ── Read access for tenant-less events ───────────────────────────────────────

create policy audit_events_select_platform_staff on audit_events
  for select using (tenant_id is null and app_is_platform_staff());

comment on policy audit_events_select_platform_staff on audit_events is
  'Platform staff may read tenant-less security events (refused logins, system actions). Tenant-scoped rows remain governed by audit_events_select.';
