# Rollback runbook — Phase 3 execution tier

How to get back to a known-good state, at three different scopes. Pick the
smallest scope that fixes the problem.

Pinned release: **0.95.0** — rollback never changes the version, so no data
migration is involved at any scope.

---

## Decide the scope first

| Symptom                                                            | Scope                                          | Section |
| ------------------------------------------------------------------ | ---------------------------------------------- | ------- |
| One worker is unhealthy or stuck                                   | Restart one replica                            | §1      |
| The tier is oversubscribed / unstable after a scale-up             | Scale down                                     | §2      |
| The Phase 3 topology misbehaves and Phase 2 topology is acceptable | Full rollback to `WORKER_AND_APP`              | §3      |
| Data is wrong (bad restore, accidental deletion)                   | Restore from backup                            | §4      |
| The release itself is suspect                                      | Version rollback to the last known-good digest | §5      |

---

## 1. Restart one worker

```bash
docker ps --filter name=activepieces-worker --format '{{.Names}}\t{{.Status}}'
docker restart --time 60 activepieces-worker-2
pnpm ap:worker:scale      # confirm slots are back
```

Safe by construction: workers hold no state (ADR-007). A run in flight on the
restarted worker is returned to the queue by the app's dispatcher
(`WAITER_TIMEOUT_MS = 50_000`) and retried.

Verify with `pnpm ap:execution:smoke`, not with `docker ps`.

## 2. Scale down

```bash
pnpm ap:worker:scale 1
```

One replica at a time. If a worker must be removed while busy, prefer
`docker stop` (SIGTERM, graceful) over `docker kill`, and accept that the in-flight
run is retried rather than completed.

## 3. Roll back to the Phase 2 topology

Phase 2 ran a single `WORKER_AND_APP` container holding every credential. Rolling
back trades the Phase 3 security reduction for the Phase 2 configuration.

```bash
# 1. Take a backup first — this is not reversible without one.
pnpm ap:backup

# 2. Return to the Phase 2 compose file from git history.
git checkout 9095d08 -- infra/activepieces/compose.yaml

# 3. Recreate the stack with the old topology.
docker compose -f infra/activepieces/compose.yaml down
pnpm ap:up

# 4. Verify execution, not just startup.
pnpm ap:execution:smoke
```

**What you lose:** the worker again holds `AP_ENCRYPTION_KEY`, `AP_JWT_SECRET`,
database, Redis and S3 credentials (ADR-007 §2), and the tier can no longer be
scaled independently. **What you keep:** all data — both topologies use the same
database, Redis and object storage, so no migration is required.

Re-applying Phase 3 afterwards is `git checkout <phase-3 commit> -- infra/...`
followed by the same recreate steps.

## 4. Restore data

```bash
pnpm ap:restore <backup-file>
```

Follow `docs/phase-2/restore-verification.md`. Two things Phase 2 established and
this runbook inherits:

1. The restore is verified as the `ap_app` role, not as a superuser, because that
   is the role the application actually uses.
2. A restore is not complete until a flow executes afterwards. Run
   `pnpm ap:execution:smoke`.

The worker has nothing to restore; only PostgreSQL and object storage are stateful.

## 5. Version rollback

Only if the pinned release itself is suspect — which the Phase 3 evidence does not
suggest, since all 34 execution-tier tests pass on it.

```bash
# Pin back to the explicitly recorded previous digest.
docker compose -f infra/activepieces/compose.yaml down
# edit compose.yaml image lines to the previous digest
pnpm ap:validate && pnpm ap:up
pnpm ap:execution:smoke
```

Version rollback is a **downgrade** and may run migrations backwards or not at
all. Take a backup first; if the previous release's schema differs, restore into a
fresh volume rather than reusing the current one.

## 6. After any rollback

1. `pnpm ap:status` — 5 healthy containers (4 in the Phase 2 topology).
2. `pnpm ap:worker:scale` — expected replicas and slots.
3. `pnpm ap:queue` — no growing waiting age.
4. `pnpm ap:execution:smoke` — **a real run, with output**.
5. `pnpm ap:webhook:smoke` — if ingress is in use.
6. Record what was rolled back and why, and which evidence in
   `docs/phase-3/test-results.md` no longer applies.

A rollback that restores health but not execution is not a rollback — that is the
Phase 2 lesson this project keeps re-learning, so it is stated in every runbook.
