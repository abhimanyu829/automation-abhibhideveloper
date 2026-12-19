# Phase 12 release decision

**Outcome: NO-GO EXTERNAL BLOCKERS**

No open critical or high technical or security defect was found. The platform cannot be released because the owner-held prerequisites (remote and CI, mail, staging DNS/TLS, alert destination, payment and AI credentials, Activepieces licence) do not exist, so the paths that matter most have no real-provider proof. The architecture is preserved and no fake success was introduced. Phase 4 RLS-187/188 stay deferred (no job service exists).

## Repo state

Branch `master`, based on `c75005b` (Phase 7). Phases 8 to 12 are committed on `master` in task 4.1 (see `git log`). No git remote.

## Final matrix counts

Format ok (after the `.prettierignore` fix), lint and typecheck pass. API unit 514, API integration 533, web 165 (one earlier run hit timeouts under load; the rerun passed 17 files), repo 92, runtime 34 passed and 0 skipped, Activepieces subset 93 (sandbox, config, deployment, platform; full `pnpm ap:test` was not completed because it needs the live stack and timed out), Activepieces recovery 7/7 (cited from Phase 11), dependency audit 0 findings, `db:status` 17 applied / 0 pending.

## Gates

| Gate | Area               | Status                  | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---- | ------------------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1   | Build, integration | PASS                    | `pnpm build` ok; `web-contract.test` 9/9; `activepieces-gates`, `billing-flow`, `usage-api` integration tests pass.                                                                                                                                                                                                                                                                                                        |
| R2   | Identity, tenant   | PASS                    | RLS and runtime-role flags (superuser/BYPASSRLS) false/false on a fresh migrated DB and on the live DB; cross-tenant integration tests pass.                                                                                                                                                                                                                                                                               |
| R3   | Marketplace        | PASS, deployment gated  | Admin publish and customer browse tested. Deployment is DISABLED/LICENSE_BLOCKED with codes `ACTIVEPIECES_FEATURE_NOT_LICENSED`, `PHASE3_INGRESS_NOT_READY`, `TEMPLATE_DEPLOYMENT_UNAVAILABLE`.                                                                                                                                                                                                                            |
| R4   | AI                 | PARTIAL / BLOCKED       | Policy and quota tested against a stand-in upstream only. Real provider BLOCKED: no credentials.                                                                                                                                                                                                                                                                                                                           |
| R5   | Billing            | PARTIAL / OWNER_BLOCKED | Signed-webhook idempotency and entitlements tested with fixtures. Razorpay sandbox: OWNER_BLOCKED_CREDENTIALS.                                                                                                                                                                                                                                                                                                             |
| R6   | Usage              | PARTIAL                 | AI tokens and workspace count only. Workflow, worker, storage and concurrency usage are NOT_IMPLEMENTED (blocked source).                                                                                                                                                                                                                                                                                                  |
| R7   | Activepieces       | BLOCKED                 | All paths gated; none working. Phase 3 Gate E not passed.                                                                                                                                                                                                                                                                                                                                                                  |
| R8   | Data, deployment   | PARTIAL                 | Fresh-DB migrate 17 applied / 0 pending. Backups: AP 174 s, restore 206 s; SaaS 10.4 s, restore 22 to 25 s. `restore-db.mjs` hardened. Remote CI and staging deploy/rollback not exercised. Object-storage backup is now PRESENT: backup, restore and readback proven on local storage (158 objects); a real R2/production bucket was not exercised. P1-REC-013 now runs through the Docker `pg_dump` fallback and passes. |
| R9   | Security           | PASS, one gap           | No critical or high open. gitleaks v8.28.0 (Docker): 0 leaks in history; working-tree hits only in git-ignored `infra/activepieces/.env`. CORS credentials header fixed. The bundle scan is now value-level using sentinels (12 variables, 0 hits). It does not read `.env`, so names not on the list go undetected.                                                                                                       |
| R10  | Operations         | PARTIAL                 | Health, pool stats and alerting implemented and tested. Alert destination unconfigured (`ALERT_DESTINATION_UNCONFIGURED`), so delivery is unverified.                                                                                                                                                                                                                                                                      |
| R11  | External prereqs   | FAIL (all missing)      | Git remote and CI; mail provider; staging DNS and TLS; alert destination; Razorpay and AI credentials; Activepieces licence, provisioning and embed-key binding; Phase 3 Gate E.                                                                                                                                                                                                                                           |

Evidence commands: `pnpm build`, `pnpm format:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test:unit`, `pnpm test:integration`, `pnpm test:repo`, `pnpm test:runtime`, `pnpm db:status`, `pnpm audit`, `docker run zricethezav/gitleaks:v8.28.0 detect`.

## Capability Gate_Status

| Capability                                                                               | Gate_Status                 |
| ---------------------------------------------------------------------------------------- | --------------------------- |
| Auth, tenancy, marketplace browse and publish, billing logic, usage reporting, AI policy | AVAILABLE                   |
| Workflows, embed, provisioning                                                           | LICENSE_BLOCKED             |
| Activation, webhooks, scheduling, alerts                                                 | INFRA_BLOCKED               |
| Mail                                                                                     | MAIL_UNAVAILABLE            |
| Payment provider (Razorpay), AI providers                                                | INFRA_BLOCKED (credentials) |

## Owner actions to reach GO (in order)

1. Add a git remote and run CI green (Phases 8 to 12 are committed locally).
2. Provide staging DNS and TLS; run staging deploy and rollback.
3. Configure the alert webhook; verify delivery. Set RPO/RTO.
4. Provide Razorpay sandbox credentials; run the sandbox payment and webhook proof.
5. Provide AI provider credentials; run real-provider policy, quota and usage proof.
6. Configure a mail provider; verify invitation and reset mail.
7. Obtain the Activepieces licence, provisioning and embed-key binding; pass Phase 3 Gate E; then implement and verify workflow-side usage.
8. Exercise object backup and restore against the real R2/production bucket.
9. Re-run this matrix and decide again.

## Limited release

A limited release (marketplace browse, accounts, billing in sandbox; workflows excluded) is technically possible. It is not recommended until credentials, DNS/TLS, CI and alerting exist, because billing and mail would have no real-provider proof and failures would go unseen.
