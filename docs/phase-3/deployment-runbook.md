# Deployment runbook — worker tier

Bringing up, verifying and operating the execution tier. Written so that someone
who has not read the rest of this project can follow it without guessing.

Pinned release: Activepieces **0.95.0**. Companion: `rollback-runbook.md`,
`worker-topology.md`, `webhook-ingress.md`.

---

## 0. Prerequisites

- Docker with Compose v2, Node 24, pnpm 11 (as pinned in `package.json`).
- Ports 8080, 55832, 56379, 59000 free on loopback.
- No secrets in the shell: everything comes from `infra/activepieces/.env`.

## 1. First deployment, from an empty machine

```bash
pnpm install
pnpm ap:setup-env        # generates .env with 9 generated secrets (mode 0600)
pnpm ap:validate         # config validation; must exit 0
pnpm ap:up               # infra up + bucket + wait + bootstrap operator
pnpm ap:status           # 5 containers healthy
```

`ap:up` runs: validate → setup-env → `infra:up` → bucket → `up -d --wait` →
bootstrap. It is idempotent; re-running it does not rotate secrets.

**Do not** run `setup-env --force` against an existing database volume: it
regenerates `AP_POSTGRES_PASSWORD` while the volume still holds the old one, and
the app will fail to connect. If you must rotate everything, bring the stack down
with `down -v` first — accepting that this destroys all data.

## 2. Verify it can actually execute (not just that it started)

```bash
pnpm ap:health                    # container + HTTP health
pnpm ap:worker:scale              # replicas and slots as the app sees them
pnpm ap:execution:smoke           # create a flow, run a Code step, assert output
```

`ap:execution:smoke` is the gate that matters. A green `ap:health` with a failing
smoke is exactly the Phase 2 failure mode (ADR-008 §"trap").

Expected smoke output: a settled run whose step output is the value the code
returned. Anything less is not success.

## 3. Verify ingress and scheduling

```bash
pnpm ap:webhook:smoke     # post to a webhook, assert a worker-executed run
pnpm ap:schedule:smoke    # publish a 1-minute schedule, wait for a real run,
                          # then disable the flow
```

Both assert a _settled run_, never an HTTP status. The schedule smoke takes about
90 s because the minimum interval is one minute.

## 4. Scaling

```bash
pnpm ap:worker:scale            # report
pnpm ap:worker:scale 2          # scale to 2 replicas, wait for healthy, then report
```

- Ceiling: **3 replicas** (script refuses 4); recommended: **2** (ADR-010).
- Scaling is safe because workers hold no state (ADR-007).
- Scale **down** one replica at a time and let slots settle between steps.

## 5. Rotating the worker token

```bash
pnpm ap:worker:token                      # verify the current token
pnpm ap:worker:token --rotate             # re-mint into .env (never printed)
docker compose -f infra/activepieces/compose.yaml up -d --no-deps worker
```

Order matters: rotate the token, then restart workers. A worker restart _before_
the rotation just reconnects with the old (still valid) token.

**Rotating `AP_JWT_SECRET`** invalidates every user session and every worker token
at once. Procedure: announce a window, rotate the secret, rotate the worker token,
restart the app and all workers, then re-issue user sessions. See
`security-review.md` §3 for why there is no lighter option.

## 6. Routine checks

| Check            | Command                   | Healthy                                           |
| ---------------- | ------------------------- | ------------------------------------------------- |
| Containers       | `pnpm ap:status`          | 5 healthy                                         |
| Worker readiness | `pnpm ap:worker:scale`    | expected replicas, slots = replicas × concurrency |
| Queue            | `pnpm ap:queue`           | `active` ≤ slots; `oldestWaitingAgeMs` small      |
| Execution        | `pnpm ap:execution:smoke` | step output matches                               |
| Backups          | `pnpm ap:backup`          | non-zero size, TOC parses                         |

Alert on **queue age** and **worker registry count**, not on container health
(`observability.md` §5).

## 7. Logs

```bash
pnpm ap:logs app        # or: worker | postgres | redis | object-storage
```

Never paste a full environment dump into a ticket. Worker diagnostics read variable
_names_ (`tests/activepieces/support/execution.ts`, `workerEnvAudit`).

## 8. Clean rebuild (what the Phase 3 evidence used)

```bash
docker compose -f infra/activepieces/compose.yaml down -v
pnpm ap:up
pnpm ap:worker:scale 1
pnpm ap:bootstrap        # re-create operator + validation project
```

Rebuild from zero is the only honest way to prove the topology works from
nothing. All Phase 3 test evidence was collected after exactly this sequence.

## 9. Pre-production checklist

- [ ] `ap:validate` exits 0 (warnings either fixed or documented with reason/owner/review date)
- [ ] `ap:worker:scale` shows expected replicas
- [ ] `ap:execution:smoke`, `ap:webhook:smoke`, `ap:schedule:smoke` all pass
- [ ] Full suite passes: `npx vitest run --config tests/vitest.activepieces.config.ts`
- [ ] No internet-facing flow uses `authType: none`
- [ ] Proxy in front of the app; app port not directly exposed
- [ ] Public DNS + certificate supplied (currently **BLOCKED** — ADR-009)
- [ ] Backup taken after verification
- [ ] Alert destination configured for queue age and worker count
