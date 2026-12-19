-- 0016 — a tenant may read the plan version and price it is subscribed to.
--
-- Companion to 0015 (entitlements). 0013 lets the request path read PUBLISHED versions of ACTIVE plans
-- and their prices only. After a newer version supersedes the one a tenant bought, or the plan is
-- archived, that tenant's subscription would join to nothing: the webhook path could not compare a
-- payment with the stored price, and the customer view could not show the plan name. These policies
-- expose exactly the version and price rows referenced by the current tenant's own subscriptions
-- (billing_subscriptions is tenant-scoped by RLS). Writes are unchanged.

create policy billing_plan_versions_select_subscribed on billing_plan_versions
  for select using (
    exists (
      select 1 from billing_subscriptions s
      where s.plan_version_id = billing_plan_versions.id
        and s.tenant_id = app_current_tenant_id()
    )
  );

create policy billing_plan_prices_select_subscribed on billing_plan_prices
  for select using (
    exists (
      select 1 from billing_subscriptions s
      where s.price_id = billing_plan_prices.id
        and s.tenant_id = app_current_tenant_id()
    )
  );
