-- Phase 4: the access catalogue — roles, permissions and their mapping.
--
-- This file is the single source of truth for what a role may do. Application code
-- checks permission keys, never role names, so adding a role is a data change here
-- rather than a code change scattered across services.
--
-- Idempotent by construction:
--   * catalogue rows are upserted (so a corrected description lands on re-run),
--   * each role's grants are reconciled to exactly the list below, so applying this
--     twice cannot leave a stale grant behind (no privilege drift).
--
-- `scope` on a permission is where the permission is *evaluated*:
--   tenant     — against the caller's tenant membership
--   workspace  — against the caller's workspace membership (or tenant-wide administration)
--   account    — against the caller's own account
--   platform   — against a platform staff membership. Customers never hold these.
--
-- Two deliberate design points from the brief (§5.3, §6.2):
--   * `tenant.workspaces.admin_all` is what lets a tenant owner/administrator act on
--     every workspace inside their tenant. It is a separate permission precisely so
--     that "tenant administrator" is a documented rule rather than an implicit one.
--   * `tenant.close` and `tenant.ownership.transfer` belong to the owner alone.

insert into permissions (key, scope, description) values
  ('tenant.read',                 'tenant',    'Read the tenant profile and its settings'),
  ('tenant.update',               'tenant',    'Update tenant name and non-privileged settings'),
  ('tenant.close',                'tenant',    'Close (retire) the tenant; owner only'),
  ('tenant.members.read',         'tenant',    'List tenant members'),
  ('tenant.members.invite',       'tenant',    'Invite a person to the tenant'),
  ('tenant.members.update_role',  'tenant',    'Change another member''s tenant role'),
  ('tenant.members.remove',       'tenant',    'Suspend or remove a tenant member'),
  ('tenant.ownership.transfer',   'tenant',    'Transfer tenant ownership; owner only'),
  ('tenant.workspaces.admin_all', 'tenant',    'Administer every workspace inside this tenant'),
  ('tenant.audit.read',           'tenant',    'Read tenant-scoped audit events'),

  ('workspace.create',            'workspace', 'Create a workspace in this tenant'),
  ('workspace.read',              'workspace', 'Read workspace metadata'),
  ('workspace.update',            'workspace', 'Update workspace name and settings'),
  ('workspace.archive',           'workspace', 'Archive the workspace'),
  ('workspace.restore',           'workspace', 'Restore an archived workspace'),
  ('workspace.delete_request',    'workspace', 'Request deletion of the workspace'),
  ('workspace.members.read',      'workspace', 'List workspace members'),
  ('workspace.members.invite',    'workspace', 'Invite a person to the workspace'),
  ('workspace.members.update_role','workspace','Change a workspace member''s role'),
  ('workspace.members.remove',    'workspace', 'Remove a workspace member'),

  ('account.security.manage',     'account',   'Change own password, MFA and security settings'),
  ('account.sessions.read',       'account',   'List own sessions'),
  ('account.sessions.revoke',     'account',   'Revoke own sessions'),

  ('platform.staff.read',         'platform',  'List platform staff memberships'),
  ('platform.staff.manage',       'platform',  'Grant or revoke platform staff roles'),
  ('platform.tenants.read',       'platform',  'Read tenant metadata for support purposes'),
  ('platform.operations.read',    'platform',  'Read operational health and incident data'),
  ('platform.config.manage',      'platform',  'Change platform configuration')
on conflict (key) do update
  set scope = excluded.scope,
      description = excluded.description;

insert into roles (id, scope, label) values
  ('tenant_owner',             'tenant',    'Tenant Owner'),
  ('tenant_admin',             'tenant',    'Tenant Administrator'),
  ('tenant_member',            'tenant',    'Tenant Member'),
  ('workspace_admin',          'workspace', 'Workspace Administrator'),
  ('workspace_editor',         'workspace', 'Workspace Editor'),
  ('workspace_operator',       'workspace', 'Workspace Operator'),
  ('workspace_viewer',         'workspace', 'Workspace Viewer'),
  ('platform_super_admin',     'platform',  'Platform Super Administrator'),
  ('platform_support_readonly','platform',  'Platform Support (read-only)'),
  ('platform_operations',      'platform',  'Platform Operations')
on conflict (id) do update
  set scope = excluded.scope,
      label = excluded.label;

-- Reconcile each role's grants. The delete makes the file authoritative: a permission
-- removed from this list is removed from the role on the next deploy.
delete from role_permissions where role_id in (
  'tenant_owner', 'tenant_admin', 'tenant_member',
  'workspace_admin', 'workspace_editor', 'workspace_operator', 'workspace_viewer',
  'platform_super_admin', 'platform_support_readonly', 'platform_operations'
);

insert into role_permissions (role_id, permission_key)
select grants.role_id, grants.permission_key
from (values
  -- Tenant Owner: everything inside the tenant, including closing it and transferring it.
  ('tenant_owner', 'tenant.read'),
  ('tenant_owner', 'tenant.update'),
  ('tenant_owner', 'tenant.close'),
  ('tenant_owner', 'tenant.members.read'),
  ('tenant_owner', 'tenant.members.invite'),
  ('tenant_owner', 'tenant.members.update_role'),
  ('tenant_owner', 'tenant.members.remove'),
  ('tenant_owner', 'tenant.ownership.transfer'),
  ('tenant_owner', 'tenant.workspaces.admin_all'),
  ('tenant_owner', 'tenant.audit.read'),
  ('tenant_owner', 'workspace.create'),
  ('tenant_owner', 'account.security.manage'),
  ('tenant_owner', 'account.sessions.read'),
  ('tenant_owner', 'account.sessions.revoke'),

  -- Tenant Administrator: runs the tenant day to day, but cannot close it or transfer it.
  ('tenant_admin', 'tenant.read'),
  ('tenant_admin', 'tenant.update'),
  ('tenant_admin', 'tenant.members.read'),
  ('tenant_admin', 'tenant.members.invite'),
  ('tenant_admin', 'tenant.members.update_role'),
  ('tenant_admin', 'tenant.members.remove'),
  ('tenant_admin', 'tenant.workspaces.admin_all'),
  ('tenant_admin', 'tenant.audit.read'),
  ('tenant_admin', 'workspace.create'),
  ('tenant_admin', 'account.security.manage'),
  ('tenant_admin', 'account.sessions.read'),
  ('tenant_admin', 'account.sessions.revoke'),

  -- Tenant Member: can be present in the tenant, but sees nothing without a workspace role.
  ('tenant_member', 'tenant.read'),
  ('tenant_member', 'tenant.members.read'),
  ('tenant_member', 'account.security.manage'),
  ('tenant_member', 'account.sessions.read'),
  ('tenant_member', 'account.sessions.revoke'),

  -- Workspace Administrator: complete control of this workspace only.
  ('workspace_admin', 'workspace.read'),
  ('workspace_admin', 'workspace.update'),
  ('workspace_admin', 'workspace.archive'),
  ('workspace_admin', 'workspace.restore'),
  ('workspace_admin', 'workspace.members.read'),
  ('workspace_admin', 'workspace.members.invite'),
  ('workspace_admin', 'workspace.members.update_role'),
  ('workspace_admin', 'workspace.members.remove'),
  ('workspace_admin', 'account.security.manage'),
  ('workspace_admin', 'account.sessions.read'),
  ('workspace_admin', 'account.sessions.revoke'),

  -- Workspace Editor: configuration changes, no membership administration.
  ('workspace_editor', 'workspace.read'),
  ('workspace_editor', 'workspace.update'),
  ('workspace_editor', 'workspace.members.read'),
  ('workspace_editor', 'account.security.manage'),
  ('workspace_editor', 'account.sessions.read'),
  ('workspace_editor', 'account.sessions.revoke'),

  -- Workspace Operator: read-only today. Execution operations arrive with their phase.
  ('workspace_operator', 'workspace.read'),
  ('workspace_operator', 'account.security.manage'),
  ('workspace_operator', 'account.sessions.read'),
  ('workspace_operator', 'account.sessions.revoke'),

  ('workspace_viewer', 'workspace.read'),
  ('workspace_viewer', 'account.security.manage'),
  ('workspace_viewer', 'account.sessions.read'),
  ('workspace_viewer', 'account.sessions.revoke'),

  -- Platform roles. Deliberately narrow: no customer content, no impersonation.
  ('platform_super_admin', 'platform.staff.read'),
  ('platform_super_admin', 'platform.staff.manage'),
  ('platform_super_admin', 'platform.tenants.read'),
  ('platform_super_admin', 'platform.operations.read'),
  ('platform_super_admin', 'platform.config.manage'),
  ('platform_super_admin', 'account.security.manage'),
  ('platform_super_admin', 'account.sessions.read'),
  ('platform_super_admin', 'account.sessions.revoke'),

  ('platform_support_readonly', 'platform.tenants.read'),
  ('platform_support_readonly', 'platform.operations.read'),
  ('platform_support_readonly', 'account.security.manage'),
  ('platform_support_readonly', 'account.sessions.read'),
  ('platform_support_readonly', 'account.sessions.revoke'),

  ('platform_operations', 'platform.operations.read'),
  ('platform_operations', 'account.security.manage'),
  ('platform_operations', 'account.sessions.read'),
  ('platform_operations', 'account.sessions.revoke')
) as grants (role_id, permission_key)
join roles r on r.id = grants.role_id
join permissions p on p.key = grants.permission_key;
