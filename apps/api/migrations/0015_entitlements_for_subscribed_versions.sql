-- 0015 — a tenant may read the entitlements of the plan version it is subscribed to.
--
-- 0013 lets the request path read entitlements of PUBLISHED versions of ACTIVE plans only. A customer
-- keeps the version it bought after a newer version supersedes it, or after the plan is archived, so
-- the resolver would see no rows and wrongly answer `capability_not_in_plan`. This policy exposes
-- exactly the entitlement rows of versions referenced by the current tenant's own subscriptions
-- (billing_subscriptions is itself tenant-scoped by RLS, so the sub-select cannot see other tenants).
-- Writes are unchanged: published rows stay immutable.

create policy billing_plan_entitlements_select_subscribed on billing_plan_entitlements
  for select using (
    exists (
      select 1 from billing_subscriptions s
      where s.plan_version_id = billing_plan_entitlements.plan_version_id
        and s.tenant_id = app_current_tenant_id()
    )
  );
