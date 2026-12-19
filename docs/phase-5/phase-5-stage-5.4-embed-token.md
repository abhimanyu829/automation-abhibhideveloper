# Phase 5 — Stage 5.4: embed-token service

Brief §8 and §20 Stage 5.4. Exit criterion: _"real token accepted by exact Activepieces release;
otherwise BLOCKED_BY_LICENSE."_ The licence is absent, so this stage delivers the signer, the gate,
the key lifecycle, and its evidence — and records the exchange as blocked.

Depends on Stage 5.3 (`650cfdf`).

## 1. What the vendor validates, verified from the shipped image

Not from documentation: from
`/usr/src/app/packages/server/api/src/app/ee/managed-authn/lib/external-token-extractor.ts` in the
running `0.95.0` container.

- `ALGORITHM = RS256` — fixed vendor-side;
- a missing header `kid` is rejected **before** the signature is verified;
- the verifier is called with the public key stored for that `kid`, `algorithm: RS256`, `issuer: null`;
- the payload fields it reads are `externalUserId`, `externalProjectId`, `firstName`, `lastName`,
  `role`, `concurrencyPoolKey`, `concurrencyPoolLimit`;
- piece filtering is read only from `version: 'v4'` + `pieceSet`, `version: 'v3'` +
  `piecesFilterType`/`piecesTags`, or a legacy `pieces` object; with none of those present it falls
  through to `PiecesFilterType.NONE`;
- `role` is resolved by name against the signing key's platform, defaulting to EDITOR;
- unrecognised claims are ignored.

That settled two design questions: we emit **no** piece claim (we do not manage piece sets, and
guessing a filter shape would be a claim about behaviour we cannot test), and we send an explicit
`role` rather than relying on the EDITOR default.

## 2. Added

| File                                                                  | Purpose                                                                                                                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/api/migrations/0009_automation_signing_keys.sql`                | Key **metadata** only: `kid`, `algorithm` (fixed to RS256 by check), `secret_ref`, `state`, timestamps; partial unique index allows at most one active key; retirement pairing enforced both ways |
| `src/integrations/activepieces/activepieces.embed-token.ts`           | Claim construction, RS256 signing, verification (for tests and diagnostics), loggable description, redaction                                                                                      |
| `src/integrations/activepieces/activepieces.signing-keys.ts`          | Metadata store (`activeKey`, `getByKid`, `list`, `rotateTo`, `retire`) and the `SigningKeySecretResolver` interface plus its environment-backed default                                           |
| `src/integrations/activepieces/activepieces.embed-session.service.ts` | `mint`, `readiness`, and `summarizeEmbedSession`                                                                                                                                                  |
| `activepieces.adapter.ts`                                             | One addition: public `requireCapability(id, correlationId)`, so the capability gate is shared instead of reimplemented beside it                                                                  |
| `activepieces.module.ts`                                              | Providers and exports for the store, resolver token, and session service                                                                                                                          |

No new dependency. The JWT is built with `node:crypto` (`sign`/`verify` with `RSA-SHA256`), which
keeps the supply chain unchanged and means the algorithm cannot be influenced by a third-party
library's options.

## 3. Evidence

| Check                                                                              | Command                                                                           | Result                                                                                   |
| ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Token unit tests                                                                   | `… vitest.unit.config.ts test/unit/activepieces-embed-token.test.ts`              | **21 passed (21)**                                                                       |
| Signing-key metadata integration                                                   | `… vitest.integration.config.ts test/integration/automation-signing-keys.test.ts` | **7 passed (7)**                                                                         |
| Real-instance adapter suite (unchanged behaviour, re-run after the surface change) | `… test/integration/activepieces-adapter.test.ts`                                 | **8/8** plus the two deployment-config cases                                             |
| Migration                                                                          | `migrate.ts up`, `migrate.ts status`                                              | `Applied 0009_automation_signing_keys.sql (52ms)`, `Applied migrations: 9`, `Pending: 0` |
| Typecheck / lint                                                                   | `tsc --noEmit`, `eslint`                                                          | exit 0 / exit 0                                                                          |

Properties proven by those tests, and how:

- **the gate precedes everything.** A key store that records consultation is never consulted on the
  unlicensed path — the refusal is `ACTIVEPIECES_FEATURE_NOT_LICENSED`, and no secret is read;
- **the signature is real.** The test generates an RSA keypair at runtime, signs, and verifies with
  the public key; the header is asserted to be exactly `{alg: RS256, typ: JWT, kid}`;
- **algorithm confusion is refused in both directions.** A token whose header says `none`, `HS256`,
  or `RS512` is rejected before the signature check;
- **tampering and wrong keys are refused.** Mutating `role` in the payload breaks the signature; a
  different public key and a mismatched `expectedKid` are both refused;
- **claims are minimal.** The claim set is asserted to be exactly eight keys, with no email, no
  `version`/`pieceSet`/`pieces`, and no `@` anywhere in the payload;
- **fail-closed key handling.** Empty, garbage, EC, public, and short RSA material each refuse with a
  distinct code;
- **the token cannot leak through logging.** A recording logger is asserted not to contain the token
  or _any_ of its three segments; the emitted log payload carries `kid`, `iat`, `exp`, `jti`, `role`;
- **rotation cannot produce two active keys.** The store retires and inserts in one transaction, and a
  direct insert of a second active row is refused by the partial unique index (`23505`);
- **revocation is not resurrection.** `retire` twice returns `true` then `false`, and the row remains
  `retired` with a timestamp;
- **the table cannot hold a key.** `information_schema` is asserted to list exactly the six metadata
  columns — a future `private_key` column would fail this test, not slip through.

## 4. Deliberate non-claims

- **`P5-090` is not passed.** No token has been presented to the licensed release; it is
  BLOCKED_BY_LICENSE with the entitlement as the unblock owner.
- **No iframe, no SDK.** Stage 5.5 is where the browser appears; nothing here implies an embedded
  builder works.
- **No audit event yet.** `mint` logs metadata; the audit wiring lands in Stage 5.8 together with the
  route that can produce the event. Recorded so it is not mistaken for done.
- **No HTTP endpoint yet.** `mint` is a service; the route arrives with the embed-session endpoint and
  must authorize through the Phase 4 evaluator first.

## 5. Blockers unchanged

Licence (embedding, provisioning, platform API); Phase 3 Gate E (activation family); Phase 4 remains
**NOT COMPLETE** with `RLS-187`/`RLS-188` deferred; no staging TLS, so `ALLOWED_EMBED_ORIGINS` cannot
be configured even with a licence.

## 6. Stage 5.5 (next)

The embedded builder frontend: the pinned SDK loader (0.17.0, no `async`/`defer`), a dedicated embed
component with explicit loading/denied/licence-disabled/expired states, cleanup on unmount and
workspace switch, allowlisted route mapping, and the CSP `frame-src`/`script-src` narrow enough that a
test can prove the iframe origin is the only one permitted. With the gate closed, the honest
deliverable is a component whose licence-disabled state is what a customer actually sees.
