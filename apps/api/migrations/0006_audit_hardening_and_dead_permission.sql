-- 0006: close two gaps found by scripts/report/phase4-verify-database.mjs
--
-- Both were invisible to every existing test, which is the point of asserting the posture
-- rather than the behaviour.

-- 1. `workspace.delete_request` was defined as a permission in 0003 but granted to no role,
--    so it could never be satisfied. A permission nobody holds is not "deny by default", it is
--    a dead permission: the feature it guards is unreachable and the matrix lies. Granting it
--    to the three roles that may legitimately request deletion of a workspace keeps the
--    owner's authority total, mirrors how `workspace.create` is granted, and leaves every
--    editor/operator/viewer role unable to reach it.
insert into role_permissions (role_id, permission_key)
values
  ('tenant_owner', 'workspace.delete_request'),
  ('tenant_admin', 'workspace.delete_request'),
  ('workspace_admin', 'workspace.delete_request')
on conflict (role_id, permission_key) do nothing;

-- 2. `saas_app` held UPDATE and DELETE on `audit_events`. Nothing exploited it: there is no
--    permissive UPDATE or DELETE policy for that table, so under RLS those statements affect
--    zero rows, and the append-only trigger raises if a row is ever reached. But the grant
--    means the append-only guarantee rested on RLS being correctly configured forever, and a
--    later `alter table ... force/disable` or a widened policy would silently make the grant
--    live. Removing the privilege makes the refusal explicit and layered instead of implicit.
revoke update, delete on table audit_events from saas_app;

-- Belt and braces: PUBLIC must never hold write privileges on the audit trail either.
revoke update, delete on table audit_events from public;
