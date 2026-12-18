--
-- 0012 — the request path may read an ACTIVE provider row.
--
-- Why this exists
-- ---------------
-- 0011 made `ai_provider_configs` staff-only for reads, which is right for the administration surface
-- but wrong for the request path: resolving a model alias needs the provider's type, gateway mapping and
-- status, and the request path runs in a TENANT scope. A member session therefore could not see the
-- provider row, the catalogue join produced nothing, and a perfectly valid model was refused as
-- `model_not_in_catalogue`. The service-key path hid the bug because a key's principal is the staff user
-- who issued it, so `app_is_platform_staff()` happened to be true there.
--
-- What is exposed
-- ---------------
-- One row condition: `status = 'active'`. Row-level security cannot project columns, so a tenant-scoped
-- read of these rows could technically see `credential_reference` — which is a *reference* such as
-- `env:OPENAI_API_KEY`, not secret material (the value lives in the gateway process environment, never
-- here). No tenant-facing endpoint serves these rows: `/admin/ai/providers` is staff-guarded, and the
-- request path selects only the columns it needs. Disabled providers stay invisible, and every write
-- stays staff-only.
--
-- Mirrors `ai_model_catalog_select_enabled` from 0011 deliberately: the runtime may see exactly the
-- catalogue and provider rows that are enabled and active, and nothing else.

create policy ai_provider_configs_select_runtime on ai_provider_configs
  for select using (status = 'active');
