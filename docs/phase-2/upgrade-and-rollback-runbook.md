# Upgrade and rollback runbook

Activepieces is pinned to `0.95.0` (ADR-001). This is how the pin moves — and how it
moves back.

## Before anything else

An upgrade is only reversible if you have the things a rollback needs: **the previous
dump, the previous `.env`, and the previous image**. Take them before touching the
pin.

```bash
pnpm ap:backup                                     # dump + manifest
cp infra/activepieces/.env artifacts/ap-env-$(date +%Y%m%d).env   # secrets (git-ignored target)
docker image inspect ghcr.io/activepieces/activepieces:0.95.0 --format '{{json .RepoDigests}}'
```

## Know what an upgrade can break

`0.95.0` changed behaviour that a `.env` from an earlier release gets wrong, and the
application now **refuses to start** rather than guessing. Expect the same class of
change in the next release:

| 0.95.0 change                                                                                               | What it means for an upgrade                                                                                                |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Invalid environment values stop startup                                                                     | Any typo or stale value is now fatal. `pnpm ap:validate` must be updated for the new release's rules **before** the upgrade |
| `AP_WORKER_CONCURRENCY` default 5 → 1                                                                       | Effective capacity can silently change                                                                                      |
| `AP_PREWARM_CACHE_ON_STARTUP`, `AP_SKIP_PREWARM_CODES`, `AP_CACHE_BASE_PATH`, `AP_QUEUE_UI_ENABLED` removed | A carried-over `.env` will fail                                                                                             |
| `latest` tracks the newest self-hosted release                                                              | Never deploy `latest`; it is a moving target                                                                                |

## Upgrade procedure

1. **Read the target release's own documentation and release notes** — at the tag,
   not on the docs site's `latest`.
2. **Resolve the digest first**, before pulling anything into the deployment:
   ```bash
   docker pull ghcr.io/activepieces/activepieces:<new>
   docker image inspect ghcr.io/activepieces/activepieces:<new> --format '{{json .RepoDigests}}'
   ```
   Compare the Docker Hub and GHCR digests, as was done for 0.95.0. If they differ,
   stop and find out why.
3. **Diff the environment.** Map every variable in the new release's documentation
   against
   [release-and-configuration-inventory.md](release-and-configuration-inventory.md);
   update `validate-config.mjs` for any changed validation rule, in the same commit
   as the pin.
4. **Back up** (above) and record the restore verification: run `pnpm ap:restore`
   _before_ the upgrade so you know the backup you are relying on is good.
5. **Update the pin in `infra/activepieces/compose.yaml`** (both app and worker — they
   must never drift), and update the digest in the configuration inventory and the ADR.
6. **Upgrade out of hours, app first or worker first?** Worker first is the safer
   order: the app keeps serving, and a stopping worker finishes its current flow
   (`stop_grace_period: 705s`). Then the app, which runs migrations.
7. `pnpm ap:validate && pnpm ap:up`
8. **Verify**: `pnpm ap:health`, sign in, then `pnpm ap:test` (90 cases). An upgrade
   that has not run the suite has not been verified.

## Rollback

Symptom decides the response:

| Symptom                                                        | Action                                                                           |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| App will not start after the upgrade (config, migration error) | Roll the image back and restore the dump if migrations ran                       |
| Starts, but runs fail                                          | Roll the image back first; a rollback is cheaper than a diagnosis under pressure |
| Starts and runs, but data looks wrong                          | Stop everything. Restore the dump, then the bucket, then bring the stack up      |

Steps:

1. `pnpm ap:down`
2. Revert `infra/activepieces/compose.yaml` to the previous tag/digest.
3. Restore `.env` from the copy taken before the upgrade.
4. If the new release ran migrations, restore the dump — **a schema migrated forward
   is not expected to be compatible with the old image**:
   ```bash
   pnpm ap:restore --from artifacts/activepieces-backups/<pre-upgrade-stamp>
   ```
   That verifies restorability; the actual replacement of the live database is the
   destructive step in
   [backup-restore-runbook.md](backup-restore-runbook.md).
5. `pnpm ap:up`, then `pnpm ap:health` and `pnpm ap:test`.

**The risky part of any rollback:** migrations run at application boot, so the old
image starting against a forward-migrated database is untested territory. Assume you
must restore. That is precisely why the pre-upgrade backup is a prerequisite rather
than a suggestion.

## What is _not_ reversible

| Change                                                   | Consequence                                                                                                                                                    |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AP_ENCRYPTION_KEY` rotation                             | Stored connections become undecryptable. There is no re-encrypt command in this deployment. Rolling back `.env` is only possible if you still have the old key |
| A restored dump from a newer release into an older image | Undefined; migrations are not reverse-compatible by contract                                                                                                   |
| A bucket used by a newer release, read by an older one   | Execution-data formats are version-internal; do not mix                                                                                                        |

## Pin maintenance checklist

For every release bump, all of the following move together in one commit:

- [ ] `infra/activepieces/compose.yaml` — app **and** worker image digest/tag
- [ ] `infra/activepieces/.env.example` — any added/removed/renamed variable
- [ ] `infra/activepieces/scripts/validate-config.mjs` — new validation rules
- [ ] `docs/phase-2/release-and-configuration-inventory.md` — release table + breaking changes
- [ ] `docs/phase-2/architecture-decisions/ADR-001-release-pin-and-edition.md` — the pin
- [ ] `tests/activepieces/deployment.test.ts` — the pinned version and digest assertions
- [ ] Backup taken and restore verified before the upgrade window
