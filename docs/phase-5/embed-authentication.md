# Phase 5 — Embed authentication and signing keys

Status: **IMPLEMENTED_BUT_LICENSE_GATED**. The signer, the key metadata store, the gate, and the
rotation path exist and are tested. No token has been exchanged with the real instance, because
embedding requires an entitlement this deployment does not have (`D-`, §0 of the audit).

## 1. What the pinned release actually validates

Read from the shipped image rather than from documentation
(`/usr/src/app/packages/server/api/src/app/ee/managed-authn/lib/external-token-extractor.ts`):

| Vendor behaviour                                                                                                                        | Consequence for us                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `const ALGORITHM = JwtSignAlgorithm.RS256`                                                                                              | We can only ever emit RS256; the algorithm is not a parameter anywhere in our signer                                                                |
| `decoded?.header?.kid` → `INVALID_BEARER_TOKEN` when absent                                                                             | A `kid` is mandatory, and it identifies which public key the vendor checks against                                                                  |
| `jwtUtils.decodeAndVerify({ key: signingKey.publicKey, algorithm: RS256, issuer: null })`                                               | The vendor pins the algorithm on _its_ side too, so algorithm confusion is not available to an attacker in either direction                         |
| payload read: `externalUserId`, `externalProjectId`, `firstName`, `lastName`, `role`, `concurrencyPoolKey`, `concurrencyPoolLimit`      | These are the only fields that carry meaning; we send the first five                                                                                |
| `pieceSet` only when `version === 'v4'`; `piecesFilterType`/`piecesTags` only when `version === 'v3'`; legacy `pieces` object otherwise | We emit **no** piece claim, which falls through to `PiecesFilterType.NONE` — the vendor's own default for a token that carries no piece restriction |
| `role` resolved by name against the signing key's platform roles, defaulting to EDITOR                                                  | We always send an explicit role from our least-privilege mapping; we never rely on the default                                                      |
| unknown claims are ignored                                                                                                              | We add only registered JWT fields (`iat`, `exp`, `jti`), and rely on none of them being _validated_ by the vendor                                   |

A payload we cannot test against the real instance stays a payload we describe precisely. `P5-090`
(real exchange) is **BLOCKED_BY_LICENSE**, not passed.

## 2. Token rules as implemented

| Rule                                               | Implementation                                                                                                    | Test                             |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| RS256 only, never `none`/HS256/custom              | `EMBED_TOKEN_ALGORITHM` is a constant; `verifyEmbedToken` refuses any other header `alg`                          | `P5-071`, algorithm-refusal case |
| Explicit `kid`                                     | `signEmbedToken` refuses a missing or malformed `kid`; header is `{alg, typ, kid}`                                | `P5-072`                         |
| Short expiry                                       | default **180 s**, minimum 30 s, maximum **600 s**, enforced at build time                                        | `P5-077`                         |
| Claims derived from authorized server-side records | identifiers come from `automation_external_identities`; `role` from `mapSaasRoleToVendorRole`                     | `P5-074`, `P5-075`, `P5-076`     |
| Minimum identity only                              | exactly eight claims; no email, no tenant, no workspace, no platform identifiers                                  | `P5-073`                         |
| No secret material                                 | private key resolved per mint and never retained, cached, or written                                              | `P5-082`, `P5-083`               |
| Fail closed                                        | missing key, unresolvable reference, malformed PEM, EC key, public key, RSA < 2048 bits all refuse before signing | `P5-079`, `P5-080`               |
| Rotation                                           | retire + activate in one transaction; at most one active key, enforced by a partial unique index                  | `P5-087`, `P5-221`               |
| Emergency revocation                               | `retire(kid)` deactivates without a replacement, and returns `false` when there was nothing to revoke             | `P5-088`                         |

## 3. Where the private key lives

```
automation_signing_keys        (database: kid, algorithm, secret_ref, state, timestamps)
        │
        └── secret_ref ──► SigningKeySecretResolver ──► private key PEM (secret store)
```

The table has six columns and none of them can hold key material; an integration test asserts the
column list against `information_schema`, so a future migration that adds a key column fails the
suite (`P5-176`).

The default resolver reads an environment variable whose _name_ is the reference. It honours only
environment-shaped references, so `vault://prod/ap/embed-signing` fails closed there rather than
being mangled into a variable lookup. A deployment binds a secret-manager resolver by overriding the
`ACTIVEPIECES_SIGNING_KEY_RESOLVER` token.

## 4. Refusal order (the property, not an implementation detail)

`ActivepiecesEmbedSessionService.mint`:

1. `adapter.requireCapability('embed_session')` — refuses `ACTIVEPIECES_FEATURE_NOT_LICENSED` before
   a key is located, before a secret is read, and before a signature exists;
2. active key lookup → `ACTIVEPIECES_CAPABILITY_UNAVAILABLE` when absent (operator error);
3. secret resolution → `ACTIVEPIECES_CAPABILITY_UNAVAILABLE` when the reference does not resolve;
4. claim construction and signing.

A unit test proves step 1 precedes step 2 with a key store that records whether it was consulted: on
the unlicensed path it is **never** called.

## 5. Revocation semantics — what is actually true

A minted token cannot be recalled from a browser that already holds it. What this deployment has:

- **new tokens stop immediately** — a suspended user, removed member, or downgraded role fails the
  authorization check on the next mint;
- **short life bounds the residual window** — at most 180 s of embed authority, and the SDK's own
  exchange is what extends it, not us;
- **emergency revocation of a key** invalidates _new_ signatures from that key immediately, and the
  vendor rejects tokens signed by a key it does not know or has been rotated away from.

Not available, and therefore not claimed: immediate in-flight iframe termination, per-session vendor
logout, or deprovisioning of an external identity through a documented API. The audit's capability
matrix records these as unavailable rather than as working features. `P5-087`/`P5-088` cover rotation
mechanics; nothing here should be read as proving the vendor honoured them, since that requires the
licence.

## 6. Blocked, and by whom

| Item                                                             | Status                                           | Unblock owner                                          |
| ---------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------ |
| `P5-090` real token exchange                                     | BLOCKED_BY_LICENSE                               | Commercial/legal confirmation of embedding entitlement |
| `P5-084` vendor rejects expired token                            | BLOCKED_BY_LICENSE (our local equivalent passes) | Same                                                   |
| `P5-086` vendor rejects unknown key                              | BLOCKED_BY_LICENSE (our local equivalent passes) | Same                                                   |
| Embed origin allowlist (`ALLOWED_EMBED_ORIGINS=[]` in the image) | INFRA_BLOCKED — no staging HTTPS origin exists   | Phase 1 staging DNS/TLS                                |
