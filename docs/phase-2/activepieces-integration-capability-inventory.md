# Activepieces integration capability inventory

What the future SaaS adapter can actually rely on. Every row was exercised against
the running deployment in this phase — the endpoint was called and the response
recorded — or is explicitly marked as untested. Nothing here is copied from a docs
page without an observation.

The OpenAPI document for the pinned release is served at
`GET /api/v1/docs` (OpenAPI 3.1.0, 139 paths). Treat that document as the contract
and this inventory as "what we verified about it".

## Authentication

| Capability           | Endpoint                                                                                            | Observed                                                                                                                        |
| -------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Operator sign-in     | `POST /v1/authentication/sign-in` `{email, password}`                                               | 200; returns a JWT in `token` plus the user record (`platformRole: ADMIN`, `verified: true`, `projectId`)                       |
| Wrong password       | same                                                                                                | 401                                                                                                                             |
| Self-service sign-up | `POST /v1/authentication/sign-up` `{email, password, firstName, lastName, trackEvents, newsLetter}` | 200 **only for the first user**; afterwards 403 `INVITATION_ONLY_SIGN_UP`. `trackEvents` and `newsLetter` are required booleans |
| Anonymous API access | `GET /v1/projects`, `/v1/worker-machines`, `/v1/users`                                              | 401/403 — a principal is required                                                                                               |
| Public endpoints     | `GET /api/v1/health`, `GET /api/v1/flags`, `GET /api/v1/pieces`                                     | 200 without a token                                                                                                             |

**Adapter dependency:** the adapter must hold an operator/service credential. There
is no API-key primitive available on the free plan (see
[the licence matrix](activepieces-license-and-feature-matrix.md)), so today it would
have to sign in with a password — which is an infrastructure credential, not a
service credential. This is the single biggest open question for the adapter
design.

## Projects

| Capability    | Endpoint                            | Observed                                                                                                                                  |
| ------------- | ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| List          | `GET /v1/projects`                  | 200 `{ data: [...], next, previous }` — paginated, not a bare array                                                                       |
| Create        | `POST /v1/projects` `{displayName}` | 201 on a fresh plan; **402 `FEATURE_DISABLED`** ("Maximum limit of 1 team project(s) reached for this plan") once one team project exists |
| Project types | —                                   | `PERSONAL` (created automatically, e.g. "Ap's Project") and `TEAM`                                                                        |

Per-tenant mapping through projects therefore requires a paid tier. Until then the
only licence-free isolation primitive is a separate Activepieces deployment per
tenant.

## Flows and versions

| Capability | Endpoint                                                 | Observed / notes                                                                                                                  |
| ---------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Create     | `POST /v1/flows` `{displayName, projectId, externalId?}` | 201. `externalId` optional, pattern `^(?!\.{2,2}$)[A-Za-z0-9._-]{1,128}$` — the natural place to store a SaaS-side correlation id |
| Read one   | `GET /v1/flows/{id}`                                     | 200; includes `version` (`id`, `state`, `valid`, `trigger`)                                                                       |
| List       | `GET /v1/flows?projectId=<id>&summary=<bool>`            | `projectId` is required                                                                                                           |
| Delete     | `DELETE /v1/flows/{id}`                                  | —                                                                                                                                 |
| **Mutate** | `POST /v1/flows/{id}` with `{type, request}`             | One endpoint, 26 operations                                                                                                       |

The mutation operations (from the pinned OpenAPI): `MOVE_ACTION`, `CHANGE_STATUS`,
`LOCK_AND_PUBLISH`, `USE_AS_DRAFT`, `LOCK_FLOW`, `IMPORT_FLOW`, `CHANGE_NAME`,
`DELETE_ACTION`, `UPDATE_ACTION`, `ADD_ACTION`, `UPDATE_TRIGGER`, `CHANGE_FOLDER`,
`DUPLICATE_ACTION`, `DELETE_BRANCH`, `ADD_BRANCH`, `DUPLICATE_BRANCH`,
`SET_SKIP_ACTION`, `UPDATE_METADATA`, `MOVE_BRANCH`, `SAVE_SAMPLE_DATA`,
`UPDATE_MINUTES_SAVED`, `UPDATE_OWNER`, `UPDATE_NOTE`, `DELETE_NOTE`, `ADD_NOTE`,
`UPDATE_SAMPLE_DATA_INFO`.

Verified while building the tests:

- `ADD_ACTION` inserts a step after a parent step:
  `{ type: "ADD_ACTION", request: { parentStep: "trigger", stepLocationRelativeToParent: "AFTER", action: {...} } }`
- A Code step is a **built-in step type, not a piece**: `type: "CODE"` with
  `settings.sourceCode = { code, packageJson }` and `settings.input`. There is no
  `@activepieces/piece-code` — asking for one returns `ENTITY_NOT_FOUND`.
- A new flow's trigger is `{ type: "EMPTY", valid: false }`, and `version.state` is
  `DRAFT`.
- **There is no `/v1/flows/{id}/publish`.** Publishing is `LOCK_FLOW` then
  `LOCK_AND_PUBLISH`, and `CHANGE_STATUS` enables/disables a flow. Any adapter that
  assumes a `publish` route will fail against this release.

## Execution and history

| Capability                | Endpoint                                                                | Observed                                                                                                                                                                                                    |
| ------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Execute a step now        | `POST /v1/sample-data/test-step` `{projectId, flowVersionId, stepName}` | 200 and **creates a real flow run** (`environment: TESTING`, `status: QUEUED`), which the worker picks up from Redis and executes. This is the only scriptable execution path verified in this phase        |
| Read a run                | `GET /v1/flow-runs/{id}`                                                | 200; exposes `status`, `steps.<name>.status`, `steps.<name>.output`, `steps.<name>.errorMessage`, `logsFileId`, `finishTime`                                                                                |
| List runs                 | `GET /v1/flow-runs?projectId=<id>&includeArchived=<bool>`               | Requires `projectId` **and** `includeArchived`; optional `flowId`, `status`, `limit`, `cursor`, `createdAfter`, `createdBefore`, `failedStepName`, `failedStepMessage`, `flowRunIds`, `dispatchIndex`       |
| Trigger a flow externally | `POST {WEBHOOK_URL_PREFIX}/<webhook path>`                              | **Not exercised.** The prefix is derived from `AP_FRONTEND_URL` and is `http://127.0.0.1:8080/...` here, i.e. not reachable outside this machine, so a webhook ingress test was out of scope for this phase |

Observed detail worth designing around: a `TESTING` run is readable by id but does
**not** appear in `GET /v1/flow-runs?projectId=…` (the list returned 0 entries while
19 test runs existed). Production runs — those created by a trigger — are the ones
that populate project run history. An adapter that reports "no executions" from the
list endpoint while testing will be right and confusing at the same time; assert
against the trigger-created runs instead.

## Pieces

| Capability                  | Endpoint                            | Observed                                                                                                                                                        |
| --------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| List catalog                | `GET /v1/pieces`                    | 200, 778 pieces, public (no token needed)                                                                                                                       |
| Read one                    | `GET /v1/pieces/{name}`             | Resolves by **name**. The path parameter is labelled `id` in the OpenAPI but a database id returns `ENTITY_NOT_FOUND piece_metadata_not_found`, so use the name |
| Sync                        | `AP_PIECES_SYNC_MODE=OFFICIAL_AUTO` | Catalog populated automatically with outbound internet                                                                                                          |
| Built-in triggers available | —                                   | `@activepieces/piece-webhook@0.2.1`, `@activepieces/piece-schedule@0.1.28`, `@activepieces/piece-manual-trigger@0.0.13`                                         |

## Workers and platform

| Capability                       | Endpoint                  | Observed                                                                                                               |
| -------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Worker registry                  | `GET /v1/worker-machines` | 200; one machine with `workerId`, live `cpuUsagePercentage`, `diskInfo`. This is how "the worker registered" is proven |
| Feature flags / deployment shape | `GET /api/v1/flags`       | Public; exposes edition, version, retention, limits, `WEBHOOK_URL_PREFIX`                                              |
| Health                           | `GET /api/v1/health`      | `{"status":"Healthy"}`                                                                                                 |
| Queue                            | Redis (BullMQ)            | Not exposed: `AP_QUEUE_UI_USERNAME`/`PASSWORD` are unset, so no queue UI                                               |

## Data objects an adapter must understand

| Object                                                                          | Where                                              | Notes                                                                                                   |
| ------------------------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `project`, `flow`, `flow_version`, `flow_run`, `user`, `platform`, `connection` | PostgreSQL                                         | 95 public tables; migrations run by the app at boot                                                     |
| Connections (credentials)                                                       | PostgreSQL, **encrypted with `AP_ENCRYPTION_KEY`** | Losing that key makes them undecryptable — it is the reason the restore script checks a key fingerprint |
| Run logs, step files, webhook payloads, flow bundles                            | Object storage, zstd-compressed                    | Read back successfully in P2-FLW-024                                                                    |
| Permanent files created by flows                                                | PostgreSQL                                         | Follows `AP_FILE_STORAGE_LOCATION` semantics                                                            |

## What the adapter needs that does not exist yet

1. **A service credential primitive.** Password sign-in or a paid-tier API key;
   decided before Phase 3/4 writes the client.
2. **A tenant isolation decision.** Projects (paid) versus one deployment per tenant
   (expensive). Blocked on the licence question.
3. **A public HTTPS origin** for webhook ingress, plus `AP_FRONTEND_URL` set to it so
   `WEBHOOK_URL_PREFIX` is correct.
4. **Idempotency and correlation.** `flow.externalId` exists and is validated; it is
   the right place for a SaaS-side identifier.
5. **Error taxonomy.** Execution failures come back as
   `steps.<name>.errorMessage` strings with an internal envelope
   (`{"__apErrorVersion":1,"message":…,"raw":…}`), not as typed errors. Any adapter
   surfacing errors to tenants must parse that envelope.
