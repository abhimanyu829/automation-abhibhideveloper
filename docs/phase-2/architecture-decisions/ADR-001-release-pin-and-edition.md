# ADR-001 — Pin Activepieces 0.95.0 as a self-hosted system

- **Status:** accepted
- **Date:** Phase 2
- **Supersedes:** none

## Context

The SaaS platform will orchestrate workflows through Activepieces. That means
Activepieces becomes part of the product's reliability surface, so its release has
to be a decision with a recorded rationale — not whatever `latest` resolved to on
the day a container was first pulled.

Three questions had to be answered together, because they constrain each other:

1. Which release do we run?
2. Which edition — community (`ce`) or enterprise (`ee`)?
3. Do we build Activepieces from source, or run the vendor image?

## Decision

1. **Pinned release: `0.95.0`.**
   - Image: `ghcr.io/activepieces/activepieces:0.95.0`
   - Multi-arch manifest digest:
     `sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39`
     (identical on Docker Hub `activepieces/activepieces` and on GHCR — verified
     by digest comparison, not by tag).
   - linux/amd64 image digest: `sha256:bbc48fa5a77b3b642258bb9e91a5afd2743b85e309a353f4a734ef176a0012f9`
   - Uncompressed size: 2,500,755,510 bytes. Entrypoint
     `["tini","--","./docker-entrypoint.sh"]`, no default command, `User` empty
     (the image runs as root — see ADR-005 for how that is contained).
2. **Run the vendor image.** No fork, no source build, no patched internals. The
   repository's own rule is that this project never contains or mutates
   Activepieces internals; a source build would make that rule false on day one.
3. **Edition: `ee`, on the free plan, with no licence key.**
   - `ee` is the vendor's own default for its Docker installer, whose docs warn
     that without it "you will not be able to activate a license key later".
   - Benefits that are real today: on `ee`, `AP_EXECUTION_MODE=UNSANDBOXED` is
     rejected at startup, so the multi-tenant-safe sandbox cannot be turned off by
     a mistyped `.env`.
   - **No paid feature is enabled, called, or claimed.** Every gated capability
     observed during testing refused with `402 FEATURE_DISABLED`
     (P2-FLW-002 records the team-project limit as the observed example).
   - Behaviour of `ce` versus `ee` sandbox enforcement was **not** tested; the
     claim above is scoped to what was observed on `ee`.
4. **Documentation is read at the pinned tag.** Every vendor statement used in
   this phase was taken from the `0.95.0` documentation/release notes, not from
   `latest` docs. See
   [release-and-configuration-inventory.md](../release-and-configuration-inventory.md)
   for the sources.

## Consequences

**Positive**

- Reproducible: the digest, not the tag, identifies what runs.
- A future commercial licence can be activated in the UI without redeploying.
- The unsafe sandbox modes are refused by the application itself, on top of our
  own validator.

**Negative / open**

- `ee` code is commercial. Whether we may run `ee` in the eventual multi-tenant
  SaaS **without** purchasing a licence, and under what terms, is a commercial
  question the vendor must answer before Phase 5 embedding. Recorded as an owner
  action in
  [known-issues-and-deferred-items.md](../known-issues-and-deferred-items.md).
- Pinning means upgrades are deliberate work, not a side effect — see
  [upgrade-and-rollback-runbook.md](../upgrade-and-rollback-runbook.md).
- 0.95.0 removed several variables (e.g. `AP_PREWARM_CACHE_ON_STARTUP`,
  `AP_CACHE_BASE_PATH`, `AP_QUEUE_UI_ENABLED`) and now refuses to start on invalid
  environment values. An old `.env` copied from an older guide **will** fail to
  boot; that is intended behaviour and is why
  [release-and-configuration-inventory.md](../release-and-configuration-inventory.md)
  maps every variable to this release.

## Alternatives considered

| Alternative              | Why not                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| Track `latest`           | No reproducible evidence; the release notes for 0.95.0 alone include breaking environment changes |
| Build from source        | Contradicts the repository's separation rule; creates a fork nobody maintains                     |
| Community edition (`ce`) | No licence-key path later; no obsolescence benefit for this phase                                 |
| Buy a licence now        | Premature: no paid feature is needed until multi-tenancy and the adapter exist                    |

## Verification

- P2-DPL-003 / P2-APP-007 / P2-ARC-009 — the running app and worker are the
  pinned release, `/flags` reports `CURRENT_VERSION=0.95.0` and `EDITION=ee`.
- P2-DPL-013 — the running image resolves to the recorded digest.
- P2-FLW-002 — a gated feature refuses with `402 FEATURE_DISABLED`.
- P2-SEC-001 — the validator refuses `UNSANDBOXED`.
