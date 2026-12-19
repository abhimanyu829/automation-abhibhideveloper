# Requirements Document

## Introduction

Closes the Phase 12 gaps that need no secret, credential or external service. Out of scope and unchanged: Git remote and CI, mail provider, staging DNS and TLS, alert destination, Razorpay and AI provider credentials, Activepieces licence, Phase 4 RLS-187 and RLS-188 (they need a real background-job service, which must not be invented).

## Glossary

- **Object_Backup**: A backup of the S3-compatible bucket objects with a manifest of keys, sizes and SHA-256.
- **Bundle_Scan**: A check that built output contains no configured secret value.

## Requirements

### Requirement 1: Object-storage backup and restore

**User Story:** As an operator, I want the stored objects backed up and restorable, so that object data is recoverable.

#### Acceptance Criteria

1. WHEN the backup command runs, THE Object_Backup SHALL copy every object of the configured bucket to a timestamped directory under `artifacts/` and SHALL write a manifest with key, size and SHA-256 per object and the totals.
2. WHEN the restore command runs, THE Object_Backup SHALL verify every file against the manifest before writing and SHALL refuse on any mismatch, missing file or missing manifest.
3. THE restore command SHALL write only into a disposable bucket whose name differs from the live bucket and SHALL refuse the live bucket name.
4. WHEN a restore finishes, THE restore command SHALL read every restored object back and compare its SHA-256, print counts and measured durations, and delete the disposable bucket unless `--keep` is passed.
5. THE backup-status command SHALL report the age of the newest object backup.
6. THE commands SHALL print no credential.

### Requirement 2: Release-path backup without a local pg_dump

**User Story:** As an operator, I want the release-path backup test to run on this machine, so that the skipped case is proven.

#### Acceptance Criteria

1. WHERE `pg_dump` is not on PATH and Docker is available with the local PostgreSQL container, THE backup script SHALL run `pg_dump` inside that container and SHALL write the same archive and manifest as the direct path.
2. THE change SHALL keep the direct path unchanged when `pg_dump` is on PATH.
3. THE test P1-REC-013 SHALL run and pass on this machine.

### Requirement 3: Built-output secret value scan

**User Story:** As a reviewer, I want proof that no configured secret value reaches built output, so that the bundle is safe.

#### Acceptance Criteria

1. THE Bundle_Scan SHALL build the web app and API with random sentinel values set in the process environment for every secret variable name (provider keys, webhook secret, gateway master key, alert URL, MFA key, database passwords) and SHALL find none of the sentinel values in `apps/web/.next` or `apps/api/dist`.
2. THE Bundle_Scan SHALL read no `.env` file and print no value.
3. THE scan SHALL be a repository script with a test.

### Requirement 4: Commit the work

**User Story:** As the owner, I want the work committed safely, so that the repository matches the product.

#### Acceptance Criteria

1. BEFORE committing, THE commit step SHALL confirm no `.env`, `artifacts/` or secret file is staged and SHALL run gitleaks over the staged changes.
2. THE commit step SHALL create the commits on `master` without rewriting history, without force and without changing Git configuration.
3. THE commit step SHALL leave the working tree clean except for git-ignored files.

### Requirement 5: Decision update

**User Story:** As the owner, I want the decision doc to match reality, so that the status is truthful.

#### Acceptance Criteria

1. THE release decision SHALL be updated to show the gaps closed and the remaining owner-held blockers, and SHALL keep the outcome NO-GO EXTERNAL BLOCKERS.
