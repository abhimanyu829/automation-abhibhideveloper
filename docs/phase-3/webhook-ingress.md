# Webhook ingress

How an HTTP request becomes a worker-executed run, what the pinned release
provides, and exactly which parts of "public HTTPS" are verified and which are
blocked.

Pinned release: Activepieces **0.95.0**. Companion: **ADR-009** (TLS decision),
`network-boundaries.md` §4.

---

## 1. Route inventory (measured against the running release)

| Route                                      | Semantics                                                                             | Use                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------- | -------------------------------------------- |
| `ANY /api/v1/webhooks/{flowId}`            | **Asynchronous** — accepts the request and returns immediately; the run happens later | Production ingress                           |
| `ANY /api/v1/webhooks/{flowId}/sync`       | Synchronous — waits for the run and returns `408` on timeout                          | Only for callers that need the result inline |
| `ANY /api/v1/webhooks/{flowId}/draft`      | Draft flow endpoint                                                                   | Authoring, not ingress                       |
| `ANY /api/v1/webhooks/{flowId}/draft/sync` | Draft, synchronous                                                                    | Authoring                                    |
| `ANY /api/v1/webhooks/{flowId}/test`       | Test-flow endpoint                                                                    | Authoring                                    |

The ingress URL is `{WEBHOOK_URL_PREFIX}/{flowId}`. **The flow id is not a
secret** — it identifies the flow, and anyone who knows it can post to it unless
the trigger authenticates the caller.

## 2. Caller authentication

The trigger is `@activepieces/piece-webhook@0.2.1`, trigger `catch_webhook`, type
`WEBHOOK`, `requireAuth: true`. Its `authType` property supports:

| `authType` | Meaning                                       |
| ---------- | --------------------------------------------- |
| `none`     | No caller authentication (default)            |
| `basic`    | HTTP Basic credentials shared with the caller |
| `header`   | A shared secret in a request header           |
| `hmac`     | A signature over the request body             |

A public deployment **must not** leave this at `none`. The mechanism exists in the
release, so this is configuration rather than custom engineering — but see §6 for
what is and is not verified about it here.

## 3. Accepted and rejected requests (verified)

Verified in `tests/webhooks/webhook.test.ts`:

| Case                                             | Expected                                                  | Test           |
| ------------------------------------------------ | --------------------------------------------------------- | -------------- |
| Valid JSON body                                  | `200`, and the payload reaches the executed step          | P3-077/078/079 |
| Run recorded                                     | Run appears in production history with the step output    | P3-078         |
| Run log persisted                                | Log artifact in object storage, parses, contains the step | P3-080         |
| Malformed JSON                                   | `4xx`, and **no** run is created                          | P3-081         |
| Unknown flow id                                  | `4xx`, not routed                                         | P3-085         |
| Cache headers                                    | No positive `max-age` on a POST response                  | P3-086         |
| Body above `AP_MAX_WEBHOOK_PAYLOAD_SIZE_MB` (25) | `4xx` refuse                                              | P3-082         |
| Small burst (6 concurrent)                       | All accepted, and every accepted request produces a run   | P3-084         |

The payload assertion is deliberately end-to-end: the test reads the _step output_
from the run record and looks for the values it posted. A `200` from the webhook is
not treated as evidence anywhere in this phase.

Trigger output shape (measured, not documented upstream):

```
{{trigger}} → { output: { method, headers, body, queryParams, rawBody } }
```

so step inputs must reference `{{trigger.output.body}}`, not `{{trigger.body}}`.
Getting this wrong produces a run that succeeds with empty input — a green test
that proves nothing, which is why the suite asserts payload values rather than
status codes.

## 4. Verified ingress chain

```
HTTPS client → proxy (TLS terminated) → app:3000 → queue → worker → sandbox
```

| Link                                              | Status here                                                                              | Evidence                               |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------- |
| App accepts a webhook and enqueues a run          | **VERIFIED**                                                                             | P3-077, response 105 ms                |
| A worker executes it                              | **VERIFIED**                                                                             | P3-079, step `SUCCEEDED`               |
| Payload arrives intact                            | **VERIFIED**                                                                             | P3-079                                 |
| Log artifact written                              | **VERIFIED**                                                                             | P3-080 (read back from object storage) |
| Refusals behave                                   | **VERIFIED**                                                                             | P3-081/082/085                         |
| TLS termination and forwarding headers            | **PARTIAL** — proxy configured and exercised locally with a locally generated CA; see §5 | `webhook-ingress` smoke                |
| Public DNS name resolving to this deployment      | **BLOCKED** — no domain or DNS control                                                   | ADR-009 unblock list                   |
| Publicly trusted certificate (ACME or commercial) | **BLOCKED** — no CA, no ACME account                                                     | ADR-009 unblock list                   |
| External client over the public internet          | **BLOCKED** — host is not publicly reachable                                             | ADR-009 unblock list                   |
| Certificate renewal                               | **BLOCKED** — depends on DNS/ACME                                                        | ADR-009 unblock list                   |

The loopback result (`http://127.0.0.1:8080`) proves the application path. It is
**not** public HTTPS, and no gate in this project is marked PASS on its strength.

## 5. TLS and proxy configuration

Decided in ADR-009:

- TLS terminates at a reverse proxy pinned by image digest; the app never
  terminates TLS and is never exposed directly.
- The proxy sets `X-Forwarded-For`, `X-Forwarded-Proto`, `Host`; the app trusts
  those headers only from the proxy.
- Minimum TLS 1.2; request body cap aligned with the app's own webhook limit;
  access logging on; HSTS only once a publicly trusted certificate exists
  (sending HSTS on a self-signed host would poison a browser).
- Webhook signing secrets live in the trigger's authentication configuration —
  never in the URL path or query string.

The local CA used to exercise this chain is generated on the machine and trusted
only by the test client. It must never be presented as a publicly trusted
certificate.

## 6. What an operator must do before going public

1. Supply the domain, DNS record and certificate (ADR-009 unblock list).
2. Set `authType` on every ingress flow to `header` or `hmac`; audit that no
   internet-facing flow uses `none`.
3. Enable access logging and confirm log redaction (`observability.md` §4).
4. Re-run the ingress smoke against the public name and record the certificate
   issuer, validity window and negotiated protocol in `test-results.md`.
5. Only then mark the public-HTTPS rows of the evidence matrix PASS.

## 7. Webhook smoke procedure

```
pnpm ap:webhook:smoke            # creates a webhook flow, posts, asserts the run
```

The script fails unless it observes a _settled run with the expected payload_ — it
does not report success on an HTTP status code alone. Implementation notes are in
`tests/activepieces/support/execution.ts` (`createWebhookFlow`,
`waitForTriggeredRun`).
