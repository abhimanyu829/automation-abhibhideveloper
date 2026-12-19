# Phase 5 — Stage 5.7: connections

**Status: IMPLEMENTED_BUT_LICENSE_GATED.** No credential can enter this system, and that is
structural rather than careful.

## 1. What was built

| Artefact                                              | Purpose                                                   |
| ----------------------------------------------------- | --------------------------------------------------------- |
| `GET …/activepieces/connections`                      | Metadata-only listing, `workspace.read`, capability-gated |
| `activepieces.connections.service.ts`                 | Gate sequence, plus a pure allowlist mapper               |
| `activepiecesConnectionSummarySchema` (`.strict()`)   | The contract that makes an extra field a failure          |
| `apps/api/test/unit/activepieces-connections.test.ts` | 4 tests, including the exclusion proof                    |

## 2. The one property that matters

`toConnectionSummary` **builds a new object** from four allowlisted fields. It does not copy a vendor
record and delete keys from it.

That distinction is the whole design. A copy-and-delete mapper leaks the next field the vendor adds;
an allowlist mapper cannot. The test feeds a realistic vendor record — `auth.access_token`,
`value.access_token`, `refresh_token`, `ownerId` — and asserts the serialized summary contains none of
those strings:

```
P5-155/P5-156 returns an allowlisted summary and no auth material
```

The contract is `.strict()` for the same reason: if a later change adds `credential` to the schema, the
schema _accepts_ it, and today it does not. The route also asserts the refusal body contains no
`access_token`/`refresh_token`/`client_secret` substring (`P5-153/P5-165`).

## 3. Health is not a guess

`healthy` is true only when the vendor reports `status === 'ACTIVE'`. `'active'`, `'ERROR'`,
`'UNKNOWN'`, and an absent status all mean false. Reporting a connection as usable because it exists
would be a small lie that a customer would discover at the worst moment.

## 4. What is not claimed

- No connection list was fetched from a real instance; the capability is `LICENSE_GATED`.
- No OAuth flow was exercised. `P5-157`–`P5-160` (state validation, exact redirect URI, no code or
  token logging) are BLOCKED: there is no OAuth path in this deployment to exercise, and inventing one
  would mean writing a redirect handler the vendor's edition does not serve.
- No reconnect UX exists. `P5-164` is therefore satisfied by absence rather than by a control:
  a customer cannot be shown an unavailable control because no control is rendered.

## 5. Blocker

Connections require a licensed project with real connections in it. Owner: commercial + vendor
edition. Nothing in this stage can change that, and no fake connection was created to make the route
return a list.
