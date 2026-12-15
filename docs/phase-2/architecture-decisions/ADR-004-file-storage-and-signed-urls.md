# ADR-004 — Execution data lives in an Activepieces-owned bucket, with signed URLs on in real environments

- **Status:** accepted
- **Date:** Phase 2
- **Supersedes:** none

## Context

Activepieces stores two different classes of data, and they do not live in the
same place:

| Data                                                           | Where it lives              | Survives a database restore?                    |
| -------------------------------------------------------------- | --------------------------- | ----------------------------------------------- |
| Projects, flows, flow versions, users, connections (encrypted) | PostgreSQL                  | Yes, **if** `AP_ENCRYPTION_KEY` is the same key |
| Run logs, step files, webhook payloads, flow bundles           | The configured file storage | No — a separate backup is required              |
| Permanent files created by flows                               | PostgreSQL                  | Yes                                             |

File storage is selected with `AP_FILE_STORAGE_LOCATION`:

- `DB` — everything in PostgreSQL. Simple, and it makes the database grow without
  bound as execution history accumulates.
- `S3` — execution data in object storage. The vendor documents this as required
  for any real throughput.

The second decision inside this one is `AP_S3_USE_SIGNED_URLS`. With it enabled,
the API answers with a `307` redirect to a pre-signed URL so the worker (or the
browser) talks to the object store **directly** instead of proxying bytes through
the app.

## Decision

1. **`AP_FILE_STORAGE_LOCATION=S3`**, with a dedicated S3-compatible server
   (`versity/versitygw:v1.12.0`), its own credentials, and a private bucket named
   `activepieces-local-private`.
2. **`AP_S3_USE_SIGNED_URLS=false` for the local deployment.**
   Signed URLs would have to be generated against a hostname the worker and the
   browser can both resolve. Locally the bucket is reachable only as
   `http://object-storage:10000` (container-only) or `http://127.0.0.1:59001`
   (host-only), so a signed URL is either unusable by one party or points at a
   name that resolves differently inside and outside Docker. Proxying through the
   app is the only correct choice here.
3. **Staging and production must set `AP_S3_USE_SIGNED_URLS=true`** and use a real
   object-store endpoint that both the worker and the browser resolve. Recorded as
   an environment-matrix obligation, not an optional nicety: with signing off, all
   execution bytes transit the app, which is a throughput and memory ceiling.
4. **The bucket is private.** Anonymous access is refused; only the configured
   credentials can read or write (P2-STO-002).
5. **The SaaS platform's bucket is a different bucket on a different server.**
   Sharing one would put two systems' execution data behind one credential.

## Consequences

**Positive**

- Execution history does not bloat the database, so `pg_dump` stays tractable.
- Direct-to-object-store transfer in real environments, with the app out of the
  data path.
- The storage path is exercised for real in this phase — files are written,
  compressed, and read back (P2-FLW-024) — rather than assumed.

**Negative / accepted**

- **Recovery is a two-part operation.** A database restore without the object
  store loses execution history; a bucket without the database loses everything
  else. Both are in [backup-restore-runbook.md](../backup-restore-runbook.md), and
  the restore script prints that limitation every time it runs.
- Local S3 traffic is worker → app → storage. Correct, but not the production
  shape; it is not evidence of production throughput.
- VersityGW exposes a single root identity, so there is no per-bucket or per-prefix
  IAM locally. Least-privilege on the storage side is a **deferred item** that a
  real object store must provide (see known issues).
- A bucket with the wrong credentials or a missing bucket stops the app at boot —
  Activepieces validates S3 in `validateEnvPropsOnStartup` and does not create the
  bucket. Hence `pnpm ap:bucket` runs before the app in `pnpm ap:up`.

## Alternatives considered

| Alternative                        | Why not                                                                                                         |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `AP_FILE_STORAGE_LOCATION=DB`      | Database grows with execution history; contradicts the vendor's production guidance                             |
| Signed URLs enabled locally        | The signed host is not resolvable by both the worker and the browser; would produce 307s to an unreachable name |
| The SaaS bucket with a path prefix | Shared credential and shared blast radius; forbidden by the separation rule                                     |
| An S3 mock                         | Would not exercise access control; a refusal test against a mock proves nothing                                 |

## Verification

- P2-STO-002 — the bucket exists and refuses anonymous access.
- P2-STO-006/007 — bucket namespace and credentials differ from the SaaS stack.
- P2-FLW-024 — a run log written by the worker is read back from the bucket and
  parses as the run's execution state (zstd-compressed).
- P2-STO-016 — the storage port is bound to `127.0.0.1` only.
- P2-DPL-001 — the app is only healthy once the bucket exists, which is the
  mechanism described above.
