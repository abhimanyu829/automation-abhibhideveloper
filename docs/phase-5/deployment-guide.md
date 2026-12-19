# Phase 5 — deployment guide

This describes how the Phase 5 integration is configured and deployed **as it exists**: a closed
commercial gate, a pinned vendor image, and no public embed origin. It also describes what would change
when a licence arrives, clearly separated so that nobody follows a licensed procedure on an unlicensed
deployment.

## 1. Prerequisites

| Item                   | State here                                                                     |
| ---------------------- | ------------------------------------------------------------------------------ |
| Pinned vendor image    | `ghcr.io/activepieces/activepieces:0.95.0`, digest `sha256:bd0e6e93…5eb1adf39` |
| Vendor stack healthy   | `pnpm ap:status`, `pnpm ap:health`                                             |
| SaaS database migrated | `pnpm db:status` → 9 applied, 0 pending                                        |
| Runtime role           | non-superuser, non-`BYPASSRLS`, non-owner (`saas_app`)                         |
| Phase 3 Gate E         | **BLOCKED** — no public HTTPS origin, no TLS                                   |

## 2. Configuration

Server-side only. None of these variables is exposed to a browser, and `NEXT_PUBLIC_ACTIVEPIECES_EMBED_ORIGIN`
is the only client-side input, which must be an origin and nothing else.

```ini
# Vendor location (server). An origin; validated at startup.
ACTIVEPIECES_BASE_URL=http://127.0.0.1:8080

# Expected and pinned versions. A mismatch is a refusal, not a warning.
ACTIVEPIECES_EXPECTED_VERSION=0.95.0
ACTIVEPIECES_EMBED_SDK_VERSION=0.17.0

# Public embed origin. Empty until a licensed deployment has one behind TLS.
ACTIVEPIECES_PUBLIC_EMBED_URL=

# Feature switches. All default to false; only the literal "true" enables one.
ACTIVEPIECES_EMBED_ENABLED=false
ACTIVEPIECES_PROJECT_API_ENABLED=false
ACTIVEPIECES_WORKFLOW_ACTIVATION_ENABLED=false
ACTIVEPIECES_WEBHOOK_TRIGGERS_ENABLED=false
ACTIVEPIECES_SCHEDULED_TRIGGERS_ENABLED=false

# Secret *references*, never values.
ACTIVEPIECES_API_KEY_SECRET_REF=
ACTIVEPIECES_EMBED_SIGNING_KEY_SECRET_REF=
ACTIVEPIECES_EMBED_SIGNING_KEY_ID=

# The commercial gate. Both must be present for anything to open.
AP_INTEGRATION_MODE=
AP_INTEGRATION_LICENCE_CONFIRMED=
```

Validation happens once, at startup, from the same environment map the application config is parsed
from. It refuses to boot when a requested feature cannot work, naming the variable to fix and never its
value. `Configure feature disabled` is not a valid state: a disabled feature simply does not attempt its
protected API.

Bounded I/O defaults: `timeoutMs` 5 000 (1 000–30 000), `maxResponseBytes` 512 KiB.

## 3. Deployment steps (unlicensed, the only supported shape today)

```powershell
pnpm install
pnpm build:contracts
pnpm db:migrate                 # 0007..0009 add the Phase 5 tables
pnpm ap:up                      # pinned vendor stack; verifies image digest
pnpm db:status                  # expect 9 applied
pnpm --filter @saas/api build
pnpm --filter @saas/web build
# start API + web, then verify:
#   GET …/activepieces/status  -> reachable true, licenceConfirmed false
```

Post-deploy verification:

| Check                  | Expected                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------- |
| `GET …/capabilities`   | `embed_session: LICENSE_GATED`, `licenceConfirmed: false`, `version 0.95.0`               |
| `GET …/status`         | `healthy true`, `embed.available false`, `embed.origin null`, `binding.provisioned false` |
| `POST …/embed-session` | `403 ACTIVEPIECES_FEATURE_NOT_LICENSED` (after CSRF and authorization)                    |
| Web UI                 | builder renders `licence_disabled`; no iframe, no SDK script, no request                  |
| CSP response header    | `frame-src 'none'`; no `cdn.activepieces.com` in `script-src`                             |

## 4. What changes when a licence exists

The order matters; doing these out of order produces an outage that looks like a code defect.

1. Record the licence and the vendor's **written** confirmation (date, reference).
2. Bind the signing-key resolver to the real secret store; insert the key **metadata** only.
3. Set `ACTIVEPIECES_EMBED_SIGNING_KEY_SECRET_REF` and `…_KEY_ID`.
4. Stand up a public embed origin with valid TLS; set `ACTIVEPIECES_PUBLIC_EMBED_URL`.
5. Set `NEXT_PUBLIC_ACTIVEPIECES_EMBED_ORIGIN` to the same origin; rebuild the web app so the CSP
   includes that `frame-src` and the SDK CDN in `script-src`.
6. Set `AP_INTEGRATION_MODE` and `AP_INTEGRATION_LICENCE_CONFIRMED`, then restart the API.
7. Provision projects through the adapter (which does not exist yet — this is a reviewed change, not a
   configuration step).
8. Only then do `ACTIVEPIECES_EMBED_ENABLED` and `ACTIVEPIECES_PROJECT_API_ENABLED` become meaningful.

Activation stays closed until Phase 3 Gate E passes, licence or not.

## 5. Rollback

| Change               | Rollback                                                                                                                                                                                                     |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Phase 5 code         | `git revert` the commit; the API refuses to boot on a configuration issue rather than half-working                                                                                                           |
| Feature switches     | set back to `false` and restart; the gate closes immediately                                                                                                                                                 |
| Migrations 0007–0009 | additive only; they do not drop data. Reverting them is not required to roll back code, because the code tolerates the older shape (`provisioning_blocked` is read as a state, `blocked_reason` is nullable) |
| Signing key          | retire the new key, re-activate the old one **only** if it was not compromised                                                                                                                               |

## 6. Environment reproduction

The pinned image plus this configuration file plus the migration set reproduce the integration. What
cannot be reproduced by configuration alone is the licence — and therefore the licensed behaviour.
