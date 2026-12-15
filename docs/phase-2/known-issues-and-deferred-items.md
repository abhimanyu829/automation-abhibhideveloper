# Known issues and deferred items

Everything this phase knows is unfinished, unverified, or fragile — with the owner
action. Nothing is listed here as done.

## Defects found and fixed (kept for the record)

Fixed, tested, and documented in [implementation-plan.md](implementation-plan.md):
the `\getenv`/psql-14 init failure, the missing-bucket boot failure, the STRICT-egress
`INTERNAL_ERROR`, the large-dump stdin failure, the hardcoded bootstrap credential,
and the bootstrap script's 401 misreading. They are listed here so that a future
reader knows these failure modes exist in this release, not just in our history.

## Open issues with an owner action

### 1. `ee` code inside a commercial SaaS needs a vendor answer — **blocks Phase 5**

The deployment runs `AP_EDITION=ee` on the free plan (ADR-001). The vendor's own
Docker installer defaults to this, but whether `ee` code may be shipped inside a
commercial multi-tenant SaaS without a licence, and on what terms, is a licensing
question, not a technical one.

**Owner action:** obtain written clarification from Activepieces before Phase 5
embedding. Fall back to `ce` if the answer is unclear — but note `ce` removes the
startup rejection of `UNSANDBOXED`, which our own validator also enforces.

### 2. Multi-tenancy is a paid feature — **shapes Phase 3/4 design**

Measured, not assumed: a second team project returns
`402 FEATURE_DISABLED` ("Maximum limit of 1 team project(s) reached for this plan"),
and the vendor documents API keys for cross-project management as Platform/Enterprise
only (P2-FLW-002).

**Owner action:** decide between (a) buying a tier that permits projects, (b) one
Activepieces deployment per tenant at licence-free cost, or (c) a different isolation
boundary. This decision gates the whole SaaS adapter.

### 3. Code steps have no network, filesystem, or environment access

The sandbox denies all three (P2-SEC-002/004/006/007). Good for containment, but a
tenant who writes a Code step expecting to call an API will fail, and our own product
should not promise otherwise.

**Owner action:** product decision — document the limitation for tenants, or design
tenant integrations around pieces instead of Code steps.

### 4. The SSRF exemption is address-based and brittle

`AP_SSRF_ALLOW_LIST=10.213.248.10` must match the app container's pinned address. If
the compose subnet or the container address changes without updating it, **every run
fails with `INTERNAL_ERROR`** (the symptom is total, not silent). Validated for the
empty case only; a _wrong_ address is caught by monitoring, not by the validator.

**Owner action:** keep the subnet and the exemption in one commit; add the synthetic
execution check from [monitoring-and-alerting.md](monitoring-and-alerting.md) to a
scheduled monitor before any environment is treated as production.

### 5. The container runs as root

The vendor image declares no `User`. Mitigated with `no-new-privileges`, no added
capabilities, no host mounts, no Docker socket, and a sandbox that never executes user
code as a privileged process — but not fixed.

**Owner action:** raise with the vendor (a rootless image would be preferable); do not
invent a `user:` override that the vendor does not support.

### 6. PostgreSQL loopback trust inside the container

The vendor image ships `host all all 127.0.0.1/32 trust`. Confined to inside the
container and acceptable only because the port is never published publicly — both
asserted in P2-DB-003. Tightening it would break the `docker exec` administration this
phase depends on.

**Owner action:** when the deployment target is real, decide whether to pin a stricter
`pg_hba.conf` and move administration to an authenticated path.

### 7. Object storage has one root identity

VersityGW exposes a single root credential, so there is no per-bucket or per-prefix
least privilege and no rotation without restarting both sides.

**Owner action:** a real object store with scoped credentials is required before
production. Recorded in ADR-004.

### 8. Backup automation and restore drills do not exist

`pnpm ap:backup` and `pnpm ap:restore` work and are tested, but nothing schedules them,
nothing stores them off-host, and no drill cadence is enforced.

**Owner action:** schedule backups, snapshot the bucket on the same cadence, and
record a quarterly restore drill. A backup pipeline rots silently.

### 9. No log shipping, metrics, or alerting

Logs are `docker logs` with bounded rotation (`10m × 3`). The alert table in
[monitoring-and-alerting.md](monitoring-and-alerting.md) is a specification, not an
implementation.

**Owner action:** add a log sink and the execution-outcome check before production.

### 10. This suite does not run in CI

The image is 2.5 GB and the suite restarts containers and writes ~400 MB of artefacts.
The repository has no Git remote, so no CI has ever run any Phase 1 or Phase 2 test
(Phase 1 owner action, repeated here because it now covers two phases).

**Owner action:** configure a remote, then decide whether Activepieces tests run in CI
(self-hosted Docker runner) or in a scheduled staging job.

### 11. Local deployment only — no TLS, no ingress, no staging, no production

`AP_FRONTEND_URL` is `http://127.0.0.1:8080`, so `WEBHOOK_URL_PREFIX` points at an
address unreachable from outside this machine, and no certificate exists. Staging
remains undeployed (Phase 1 ADR-0004 D1–D6 still open).

**Owner action:** choose the deployment target; then follow
[upgrade-and-rollback-runbook.md](upgrade-and-rollback-runbook.md) and set
`AP_S3_USE_SIGNED_URLS=true` (ADR-004).

### 12. Worker capacity is a functional baseline, not a plan

One worker, `AP_WORKER_CONCURRENCY=1`. The vendor's sizing rule (workers = peak
concurrent flows, apps = ⌈workers/10⌉, worker 0.5 vCPU/1 GB) has not been validated
here, because there is no representative load.

**Owner action:** load-test in staging before committing to a capacity number.

### 13. `POSTHOG_PROJECT_TOKEN` is served to the frontend even with telemetry disabled

`AP_TELEMETRY_ENABLED=false` is set and `/flags` still returns a non-null PostHog
token. Treating that as "telemetry off" is an application-level claim, not a network
guarantee.

**Owner action:** if telemetry must be provably absent (data-residency reasons),
block the endpoint at the edge or confirm behaviour with the vendor.

### 14. `WEBHOOK_URL_PREFIX` derives from `AP_FRONTEND_URL`

A wrong `AP_FRONTEND_URL` produces a silently wrong webhook base URL — the kind of bug
that only appears when a customer's webhook never fires.

**Owner action:** assert the prefix in the staging smoke test (`GET /api/v1/flags`).

### 15. TESTING runs do not appear in project run history

`POST /sample-data/test-step` creates a real run (`environment: TESTING`) that is
readable by id but absent from `GET /flow-runs?projectId=…`. Confusing for anyone
building a run-history UI.

**Owner action:** in the adapter, read production runs for history and test runs by
id for the test affordance; do not treat the list as a complete execution log.

## Deferred to later phases (correctly out of scope)

| Item                                                                                     | Phase                            |
| ---------------------------------------------------------------------------------------- | -------------------------------- |
| SaaS adapter: tenant mapping, provisioning, service credential, error taxonomy           | 3/4                              |
| Public ingress: TLS, reverse proxy, real hostname, webhook ingress test (P2-FLW-021/023) | with the deployment target       |
| Licence purchase and paid-feature enablement                                             | commercial decision              |
| Separate-workers shape with `AP_WORKER_TOKEN` (no DB/Redis creds on workers)             | when throughput matters          |
| Worker groups, tenant-level connection scoping, audit logs                               | paid tier                        |
| Secrets management integration (Vault/KMS) replacing `.env`                              | staging                          |
| Upgrade automation and a release-bump checklist run                                      | when a second release is adopted |
