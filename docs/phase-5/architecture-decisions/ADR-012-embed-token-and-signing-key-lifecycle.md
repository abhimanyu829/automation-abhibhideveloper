# ADR-012 — Embed tokens are signed with a referenced RS256 key, and key metadata is a table

- **Status:** Accepted
- **Date:** 2026-06-12
- **Phase:** 5 (Stage 5.4)
- **Depends on:** ADR-011 (adapter boundary and capability gates)

## Context

The official embedding flow has the SaaS backend sign a short-lived JWT that the vendor's
`external-token-extractor` verifies against a public key registered for the token's `kid`, then
exchanges for a longer-lived session. Read from the shipped `0.95.0` image rather than from the docs:

- the algorithm is fixed to RS256 on the vendor side, and a header without `kid` is rejected before
  the signature is even checked;
- the fields actually read are `externalUserId`, `externalProjectId`, `firstName`, `lastName`,
  `role`, `poolKey`-style fields, and piece-filter claims only for `version` v3/v4 or a legacy
  `pieces` object; with none present it defaults to `PiecesFilterType.NONE`;
- unknown claims are ignored, so adding one buys nothing except a claim about validation we have not
  performed.

This deployment has **no licence**, so no token can be exchanged today. The design decision still has
to be made now, because the cost of getting key handling wrong is not paid back later: a private key
in a database column, an algorithm parameter, or a `kid`-less header are all permanent liabilities
that tests written afterwards tend to bless.

## Decision

1. **RS256 only, not a parameter.** `signEmbedToken` takes no algorithm. Verification refuses any
   header whose `alg` is not `RS256` — including `none` and `HS256` — before checking the signature.
2. **`kid` is mandatory and shape-checked** (`^[A-Za-z0-9._-]{8,64}$`), both when signing and in the
   database, so a key id cannot smuggle a claim separator or a path.
3. **Key material never enters the database.** `automation_signing_keys` stores `kid`, `algorithm`,
   `secret_ref`, `state`, and timestamps. `secret_ref` names a secret-store entry; the resolver is the
   only path to the PEM. An integration test asserts the column list against `information_schema`, so
   a future migration that adds a key column fails the suite rather than passing review.
4. **At most one active key, enforced by the database.** A partial unique index on `(algorithm) where
   state = 'active'` means two simultaneously active keys are impossible; rotation retires and
   inserts in one transaction, so there is no window and no code path that activates first.
5. **Retirement is paired and ordered.** `state = 'active'` implies `retired_at is null`, and
   `state = 'retired'` implies it is set and not before `created_at`. "Active but retired" is
   unrepresentable.
6. **Emergency revocation is available without replacement.** `retire(kid)` leaves zero active keys
   and returns `false` when there was nothing to revoke: refusing to mint is a safe state, whereas
   silently reusing a compromised key is not.
7. **Claims are built from authorized records, minimally.** Exactly eight claims: the two external
   identifiers, the mapped vendor role, first/last name (control characters stripped, 100-character
   cap), `iat`, `exp`, `jti`. No email, no tenant, no workspace, no platform identifier, and no
   piece-filter claim.
8. **Lifetime is minutes.** Default 180 s, floor 30 s, ceiling 600 s, enforced at build time.
9. **The gate runs before the key.** `mint` calls `requireCapability('embed_session')` first; a test
   with a recording key store proves the store is never consulted on the unlicensed path.
10. **The token is not loggable by accident.** `summarizeEmbedSession` and
    `describeEmbedTokenForLog` return metadata (`kid`, `iat`, `exp`, `jti`, `role`) as distinct types;
    a test asserts the recorded log payload contains neither the token nor any of its three segments.

## Alternatives considered

- **A JWT library** (`jsonwebtoken`, `jose`). Rejected: `node:crypto` produces the same token with no
  new dependency, and the algorithm cannot be influenced by library options or by a compromised
  transitive package. The whole JWS compact form is ~40 lines here.
- **Key material in an encrypted database column.** Rejected: it puts a second decryption path into a
  table that is dumped, backed up, and queried by support, for no benefit over a secret reference.
- **A single long-lived key with no table.** Rejected: no rotation, no revocation, no record of which
  key signed a token last month, and no way to answer "was this token ours?" after an incident.
- **`version: 'v4'` + `pieceSet` claims from the start.** Rejected for now: piece sets are a licensed,
  unverified capability here, and emitting a filter claim we cannot test would be inventing vendor
  behaviour.
- **Trusting the vendor's EDITOR default role instead of sending one.** Rejected: a default is not an
  authorization decision, and our mapping is deliberately least-privilege.

## Consequences

- Rotation is an operator action with a database record: insert the new key, retire the old one, in
  one transaction, and old tokens are explained by retained rows rather than by memory.
- A missing or unresolvable key fails as `ACTIVEPIECES_CAPABILITY_UNAVAILABLE` (operator problem),
  which is intentionally *not* the same code as a licence refusal (commercial problem).
- Revocation of an already-issued token is not possible; the residual window is bounded by the
  180 s default and by the fact that new mints stop immediately. This is documented as a limitation
  rather than described as instant revocation.
- The vendor acceptance of our tokens remains unproven until the licence exists. `P5-090` is
  BLOCKED_BY_LICENSE; local verification proves shape and authenticity, not vendor acceptance.

## Verification

`test/unit/activepieces-embed-token.test.ts` (21 cases, including an RSA keypair generated at runtime,
algorithm-confusion refusal, tamper and wrong-key refusal, fail-closed key handling, and log
redaction), `test/integration/automation-signing-keys.test.ts` (7 cases, including the partial unique
index, retirement pairing, revocation idempotency, and the `information_schema` column assertion).
Migration `0009_automation_signing_keys.sql` applied; `Applied migrations: 9`, `Pending: 0`. Documented
in `docs/phase-5/embed-authentication.md`.

## Status in one line

Signer, key metadata, rotation, revocation, and refusal ordering: **done and tested**. Real vendor
exchange: **BLOCKED_BY_LICENSE**, unblock owner is the commercial entitlement decision.
