# Template package format (schema version 1)

A template is a ZIP archive with a required `manifest.json` and a required workflow export file, plus
optional human documentation. The package is an **artefact, not a program**: nothing inside it is
executed, ever — not during upload, not during validation, not during publish.

## Layout

```
<slug>.zip
├── manifest.json        required — the authoritative version metadata
├── workflow.json        required — the Activepieces workflow export (see below)
├── README.md            optional — long-form documentation
└── assets/…             optional — .md, .txt, .png, .svg, .jpg, .jpeg, .gif only
```

File names are matched case-sensitively. Directories are implied by entry names; an explicit directory
entry is allowed but contributes nothing.

## `manifest.json`

```json
{
  "packageSchemaVersion": 1,
  "templateSlug": "lead-intake-basic",
  "version": "1.0.0",
  "name": "Lead Intake Starter",
  "summary": "A starter workflow for capturing leads.",
  "description": "Detailed template description.",
  "category": "sales",
  "tags": ["lead", "crm", "starter"],
  "activepieces": {
    "minVersion": "0.95.0",
    "maxVersion": "0.95.x",
    "requiredPieces": ["@activepieces/piece-slack"]
  },
  "setupInstructions": ["Connect the required service", "Configure the fields"],
  "workflowFile": "workflow.json"
}
```

Field rules, as enforced by `templateManifestSchema` in `packages/contracts`:

| Field                                    | Rule                                                                                                       |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `packageSchemaVersion`                   | Must be exactly `1`. There is no negotiation; an unknown version is an error.                              |
| `templateSlug`                           | `^[a-z0-9][a-z0-9-]{2,63}$`. Must equal the slug of the template it is uploaded to.                        |
| `version`                                | Semantic version, unique per template.                                                                     |
| `name`                                   | 1–120 characters.                                                                                          |
| `summary`                                | 1–280 characters.                                                                                          |
| `description`                            | 0–8000 characters, plain text.                                                                             |
| `category`                               | One of the catalogue categories (`sales`, `marketing`, `operations`, `support`, `finance`, `engineering`). |
| `tags`                                   | Up to 20, each `^[a-z0-9][a-z0-9-]{0,31}$`.                                                                |
| `activepieces.minVersion` / `maxVersion` | Version or `x`-wildcard range; `maxVersion` may be `null`.                                                 |
| `activepieces.requiredPieces`            | Up to 50 piece names matching `^(?:@[a-z0-9][a-z0-9-]{0,49}/)?[a-z0-9][a-z0-9-]{0,63}$`.                   |
| `setupInstructions`                      | Up to 30 strings, each ≤1000 characters.                                                                   |
| `workflowFile`                           | Relative path of the workflow export inside the archive.                                                   |

The schema is `.strict()`: an unknown field is a validation **error**, not a field silently ignored. That
is deliberate — a package author who adds `"deployment": {...}` must learn now that nothing reads it.

## Metadata source of truth

Two places hold metadata, and they do different jobs:

- **The manifest** is authoritative for _immutable version_ facts: version, declared Activepieces
  range, required pieces, setup instructions. They are copied into the version row at upload and are
  never edited afterwards.
- **The platform catalogue row** (`automation_templates`) is authoritative for _customer-facing listing_
  and lifecycle: name, summary, description, category, tags, pricing display metadata, status.

They are reconciled at upload: `templateSlug` must match the target template's slug, and a mismatch is
refused. Name/summary/category/tags in the manifest are accepted as declared but do **not** overwrite
the catalogue row — an administrator edits the listing explicitly. This is why the UI shows the manifest
values on the version and the catalogue values on the template, rather than hoping the two agree.

## Workflow file

The workflow file must be a JSON **object**. Its internal fields are preserved byte-for-byte; the
validator does not rewrite, normalise, or "fix" anything.

**Format status is `unverified` in this build, and that is the honest state.** Activepieces 0.95.0 is
pinned in the repository, but no real 0.95.0 export fixture exists here and no documented import format
is available offline. The validator therefore checks that the file is well-formed JSON with an object at
the top level and records `workflowFormatStatus = 'unverified'`. It does not claim the workflow will
import. Fabricating a shape from a newer release would be worse than saying nothing.

Consequently every uploaded version reports `validationStatus = 'compatibility_unverified'` unless it
has warnings, and the deployment preflight reports `WORKFLOW_IMPORT` as blocked.

## Limits

Configuration-driven (`apps/api/src/config/parse-env.ts`), with these defaults:

| Limit                 | Env                                              | Default |
| --------------------- | ------------------------------------------------ | ------- |
| Compressed upload     | `TEMPLATE_PACKAGE_MAX_BYTES`                     | 5 MiB   |
| Uncompressed contents | `TEMPLATE_PACKAGE_MAX_UNCOMPRESSED_BYTES`        | 25 MiB  |
| Archive entries       | `TEMPLATE_PACKAGE_MAX_ENTRIES`                   | 200     |
| Single entry          | constant `TEMPLATE_PACKAGE_LIMITS.maxEntryBytes` | 10 MiB  |

The 5 MiB default is deliberately below `STORAGE_MAX_OBJECT_BYTES`; the parser refuses to start if the
compressed limit exceeds what storage can hold, or if the uncompressed limit is below the compressed one.

## Rejected by construction

Absolute entry names, `..` traversal, duplicate names after normalisation, symlinks, special files
(devices, sockets, FIFOs), encrypted entries, unsupported compression methods, ZIP64, multi-disk
archives, `.exe`/`.dll`/`.so`/`.bat`/`.cmd`/`.ps1`/`.sh`/`.js`/`.mjs`/`.cjs` and similar executables or
code bundles, and anything outside the allow-list above.

The reader never extracts to the web root, and never extracts to disk at all: entries are read into
memory, bounded by the limits, and the whole archive is discarded after validation.

## Building one by hand

```bash
# from a directory containing manifest.json, workflow.json, README.md
zip -r lead-intake-basic.zip manifest.json workflow.json README.md
```

Then upload it to the template's version route (see `template-lifecycle-and-api.md`). Checksums are
computed server-side after the bytes arrive — a client-supplied digest is never trusted or accepted.
