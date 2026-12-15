# Phase 2 — Activepieces core infrastructure, secure self-hosted deployment, and operational baseline

Phase 2 stands up Activepieces as a **separate system** next to the Phase 1 SaaS
platform, runs it under the vendor's supported self-hosted topology, and proves
with executed tests that it works: flows execute, the worker is real, execution
history exists, secrets stay put, and a backup has actually been restored.

Phase 1 (foundation, repository, base infrastructure) is complete and unchanged
by this phase. Everything here is additive.

- **Pinned release:** Activepieces `0.95.0`
  (`ghcr.io/activepieces/activepieces:0.95.0`), deployed from
  `infra/activepieces/compose.yaml`.
- **Status:** complete, with the limitations recorded in
  [known-issues-and-deferred-items.md](known-issues-and-deferred-items.md).
- **Gate:** Phase 3 has not been started. Nothing in this phase configures the
  SaaS product, its tenants, or its Activepieces integration.

## Read in this order

| Document                                                                                             | What it answers                                                              |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [phase-1-handover-inspection.md](phase-1-handover-inspection.md)                                     | What Phase 1 handed over, and what was verified before changing anything     |
| [implementation-plan.md](implementation-plan.md)                                                     | The ordered plan, its gates, and what changed while executing it             |
| [architecture.md](architecture.md)                                                                   | How the two systems fit together, with the separation table                  |
| [architecture-decisions/](architecture-decisions/)                                                   | ADR-001…ADR-006 for every non-obvious choice                                 |
| [activepieces-license-and-feature-matrix.md](activepieces-license-and-feature-matrix.md)             | What the licence allows, what is gated, and what that means for the SaaS     |
| [release-and-configuration-inventory.md](release-and-configuration-inventory.md)                     | The pinned release, digests, and every environment variable, with its source |
| [deployment-runbook.md](deployment-runbook.md)                                                       | Bring it up, take it down, and the failure modes seen doing it               |
| [admin-access-and-bootstrap.md](admin-access-and-bootstrap.md)                                       | How the first operator exists and how access is controlled afterwards        |
| [activepieces-integration-capability-inventory.md](activepieces-integration-capability-inventory.md) | Every integration surface the future SaaS adapter can rely on                |
| [security-and-network-controls.md](security-and-network-controls.md)                                 | Sandbox, egress, secrets, network boundaries, and residual risk              |
| [monitoring-and-alerting.md](monitoring-and-alerting.md)                                             | What to watch and what a healthy deployment looks like                       |
| [backup-restore-runbook.md](backup-restore-runbook.md)                                               | Backup, restore, and what a database dump does _not_ recover                 |
| [upgrade-and-rollback-runbook.md](upgrade-and-rollback-runbook.md)                                   | Upgrading the pinned release and getting back                                |
| [test-plan.md](test-plan.md) / [test-results.md](test-results.md)                                    | Every test ID, what it proves, and what actually ran                         |
| [known-issues-and-deferred-items.md](known-issues-and-deferred-items.md)                             | Defects, limitations, owner actions, and deferred work                       |
| [phase-2-completion-report.md](phase-2-completion-report.md)                                         | The 19-section completion report                                             |

## Run it

```bash
pnpm ap:up        # validate config -> generate .env -> infra -> bucket -> app+worker -> operator
pnpm ap:health    # container state + /api/v1/health, refuses to hide a degraded deployment
pnpm ap:test      # the Phase 2 suite (89 cases) against this deployment
pnpm ap:backup    # pg_dump + manifest + pg_restore --list verification
pnpm ap:restore   # restores into a throwaway database and verifies the restore
pnpm ap:down      # stop; volumes survive, `down -v` is the only way to lose data
```

`pnpm ap:up` is idempotent and safe to re-run. It is also the only supported way
to start the stack: the step order matters (the object bucket must exist before
the app starts, or the app refuses to boot — see
[deployment-runbook.md](deployment-runbook.md)).

## What is where

```
infra/activepieces/
  compose.yaml                  the deployment (app, worker, postgres, redis, object storage)
  .env.example                  every variable, documented, placeholders only
  .env                          generated local secrets (git-ignored)
  postgres/init/01-init.sql.sh  least-privilege role + pgvector, runs at first init
  scripts/                      setup-env, validate-config, ensure-bucket, bootstrap-operator,
                                health-check, backup-postgres, restore-postgres, s3-client
tests/activepieces/             the Phase 2 suite (config, deployment, platform, recovery)
artifacts/activepieces-backups/ backups and manifests (git-ignored)
```

## Deliberate limits of this phase

Recorded here so no later phase assumes more than was built:

- Local deployment only: HTTP on `127.0.0.1`, no TLS, no public webhook URL, no
  staging or production environment yet.
- One worker at concurrency 1 — enough to prove execution, not a sizing decision
  for real traffic.
- The SaaS adapter (tenant → Activepieces project mapping, provisioning, API
  keys) belongs to later phases and does not exist yet. Its _dependencies_ are
  inventoried in
  [activepieces-integration-capability-inventory.md](activepieces-integration-capability-inventory.md),
  including the one that needs a commercial licence.
