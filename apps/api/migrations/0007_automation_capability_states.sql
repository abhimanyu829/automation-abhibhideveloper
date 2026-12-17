-- 0007: what a blocked automation binding is allowed to say
--
-- Phase 4 could only say "there is no automation environment" (`unassigned`, `not_provisioned`).
-- Phase 5's preflight established that every provisioning path is unavailable for a reason that
-- the deployment must be able to *name*: no licence, a plan limit, or blocked ingress. This
-- migration adds that reason without adding a way to claim readiness.
--
-- The invariant that survives unchanged: `external_project_ref` stays null. A binding may now say
-- why it is blocked; it still cannot say it is provisioned, cannot carry an Activepieces project
-- identifier, and therefore cannot represent a workspace as workflow-ready.

alter table public.automation_environment_bindings
  drop constraint if exists automation_bindings_state_valid;

alter table public.automation_environment_bindings
  drop constraint if exists automation_bindings_no_ref_until_provisioned;

alter table public.automation_environment_bindings
  add column if not exists blocked_reason text;

-- Three states, all of which mean "no automation environment is assigned".
alter table public.automation_environment_bindings
  add constraint automation_bindings_state_valid
  check (state in ('unassigned', 'not_provisioned', 'provisioning_blocked'));

-- A blocked binding must say why; a reason may not linger on an unblocked one.
alter table public.automation_environment_bindings
  add constraint automation_bindings_blocked_reason_paired
  check ((state = 'provisioning_blocked') = (blocked_reason is not null));

-- A closed vocabulary, so a reason cannot become free text that leaks vendor detail to a client.
alter table public.automation_environment_bindings
  add constraint automation_bindings_blocked_reason_valid
  check (
    blocked_reason is null
    or blocked_reason in ('licence_required', 'plan_limit', 'infra_blocked', 'not_configured')
  );

-- No reference, ever, until a later reviewed migration introduces a provisioned state.
alter table public.automation_environment_bindings
  add constraint automation_bindings_no_ref_until_provisioned
  check (external_project_ref is null);

comment on column public.automation_environment_bindings.blocked_reason is
  'Why this workspace has no automation environment. Null unless state = provisioning_blocked. Vocabulary: licence_required | plan_limit | infra_blocked | not_configured.';
