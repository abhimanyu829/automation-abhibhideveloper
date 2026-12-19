# Security and validation

What Phase 6 enforces, how it is verified, and — just as importantly — what it does **not** claim.

## Authorization

- **Admin surface**: `AuthGuard`, `CsrfGuard`, the shared authorization guards, `@PlatformStaff()` and
  `@RequirePermission('platform.templates.*')`. Staff membership alone is not enough: the session must be
  at `mfa` level. Verified by `TPL-02` (denial, `MFA_REQUIRED`, and the same account succeeding after the
  challenge) and `TPL-02/TPL-19` (support `read` can list but cannot create or publish).
- **Customer surface**: `AuthGuard` only. The catalogue is global; a tenant guard would be theatre.
  Anonymous callers get `401 UNAUTHENTICATED` (`TPL-20`).
- **Server-side visibility, not browser-side hiding.** `GET /templates` selects published rows only. A
  draft/archived slug answers `404 TEMPLATE_NOT_FOUND` to a customer (`TPL-14`) and the refusal does not
  echo the row's id.
- No new role, no new permission namespace, no bypass path. Migration `0010` inserts the three
  `platform.templates.*` keys into the existing catalogue and grants them to existing roles.

## Row-level security

Templates are **global platform resources**, so they are not given a fake tenant id. Migration `0010`
keeps `FORCE ROW LEVEL SECURITY` and adds explicit policies:

| Table                          | Policy                          | Rule                                                                                   |
| ------------------------------ | ------------------------------- | -------------------------------------------------------------------------------------- |
| `automation_templates`         | `select_published`              | `status = 'published'` — any authenticated reader                                      |
|                                | `select_staff`                  | `app_is_platform_staff()` — staff see every status                                     |
|                                | `insert_staff`, `update_staff`  | `app_is_platform_staff()`                                                              |
|                                | _(no delete policy)_            | deletion is impossible; archive is the terminal state                                  |
| `automation_template_versions` | `select_published`              | the version is its template's `published_version_id` **and** the template is published |
|                                | `select_staff`                  | `app_is_platform_staff()`                                                              |
|                                | `insert_staff`                  | `app_is_platform_staff()`                                                              |
|                                | _(no update, no delete policy)_ | **immutability**                                                                       |

The absence of an `UPDATE`/`DELETE` policy is the immutability mechanism: under `FORCE RLS` a refused
write affects zero rows rather than raising, so the service asserts `rowCount = 1` and fails as
`DEPENDENCY_UNAVAILABLE` if it does not. `TPL-12` proves the database refuses both directly — an `UPDATE`
and a `DELETE` issued as the runtime role affect 0 rows and the version is still there.

Storage of internals is protected by **projection**, not by RLS column privileges:
`storage_object_key`, `sha256_checksum` and validation detail live only in the staff projection;
`toMarketplaceSummary`/`getPublishedDetail` list fields explicitly rather than spreading a row. `TPL-18`
asserts the customer payload contains none of those keys. Claiming column-level RLS here would be false:
the policy is row-level, the protection is the projection, and the test checks the projection.

## Package handling

Order of operations in `addVersion`:

1. Body read as raw bytes, size-checked **before** parsing.
2. `validateTemplatePackage` — pure function over the buffer, no disk, no execution.
3. On errors: audit `template.version.rejected` (`outcome: denied`), answer `400 TEMPLATE_PACKAGE_INVALID`
   with redacted findings, store nothing.
4. On success: `sha256` computed from the bytes that were validated, object written to the private
   prefix, row inserted, `deleteQuietly(key)` on any later failure (`TPL-25`).

`zip-reader.ts` is a small in-memory reader: central directory only, CRC verified per entry, no extraction
to disk, explicit refusals for absolute names, traversal, duplicates, symlinks (`S_IFLNK` in the external
attributes), device/FIFO entries, encryption, unsupported compression, ZIP64 and multi-disk archives.

Extension allow-list: `manifest.json`, `workflow.json`, `README.md`, and `assets/**` restricted to
`.md`, `.txt`, `.png`, `.svg`, `.jpg`, `.jpeg`, `.gif`. Executables and code bundles are refused by
extension _and_ the archive is rejected as a whole — the upload either becomes a version or is not stored
at all.

### Secret detection

Best-effort, and described as such everywhere it appears. Patterns match credential **values**, not
property names:

- a `sk-`/`sk_live_`-style API key (≥20 trailing characters) → **error**
- a PEM `-----BEGIN … PRIVATE KEY-----` block → **error**
- a high-entropy 32+ character opaque value in a credential-named field that is _not_ an obvious
  placeholder (`{{...}}`, `your-…`, `<…>`, `CHANGEME`, `example`) → **warning**
  (`secret_review_required`), requiring administrator review

A documented placeholder (`"apiKey": "{{SLACK_TOKEN}}"`) is accepted (`TPL-09`). Detected values are never
logged and never returned — findings carry the entry **path** and a reason only, and `TPL-09` asserts the
member/secret text does not appear in the response.

This is a static check. It is not a malware scan, an entropy guarantee, or a statement that the workflow is
safe to execute, and no document in this phase says otherwise.

## Transport and input

- CSRF: every admin mutation goes through the existing `CsrfGuard` with the double-submit token.
- Rate limits: uploads and publishes use the existing sensitive limiter (per staff member + IP).
- No customer-supplied identifiers: storage keys, checksums, statuses and version ids are server-derived
  or validated against the row before use. `versionId` is a `uuid` in the schema.
- Every parameter is validated (`ZodValidationPipe` for body/query/param), every response parsed against
  its contract schema, every query parameterised.
- `reason`/`details` fields are stable codes plus safe prose; stack traces, object keys and validator
  internals never reach a customer response. The customer detail payload also never contains a URL
  (`TPL-22`), so no signed link can be inferred.

## Audit

Recorded through the existing audit service, inside the same transaction as the change:

| Action                      | Outcome    | Target             |
| --------------------------- | ---------- | ------------------ |
| `template.created`          | success    | template           |
| `template.updated`          | success    | template           |
| `template.version.uploaded` | success    | version            |
| `template.version.rejected` | **denied** | template           |
| `template.submitted`        | success    | template           |
| `template.published`        | success    | version + template |
| `template.unpublished`      | success    | template           |
| `template.archived`         | success    | template           |

Each event carries `actorType: 'platform_staff'`, the acting `actor_id`, the template/version id, and
safe metadata (version string, checksum, blocked capability names) — never workflow contents. `TPL-24`
reads the rows back and asserts actor, outcome, and the denial record.

## Known limitations, stated plainly

1. Workflow import compatibility is `unverified`; there is no 0.95.0 export fixture in this repository.
2. Secret detection is pattern-based and advisory in the ambiguous case.
3. Published versions are immutable at the database level; nothing physically prevents an operator with
   migration credentials from rewriting a row. That is the same boundary every other table has.
4. Package bytes are held in memory during validation (5 MiB default). That is a deliberate trade — a
   temp-directory pipeline would add cleanup failure modes for no security gain at this size.
5. No malware scanning, no sandbox execution, no content disarm. Not implemented, not claimed.
