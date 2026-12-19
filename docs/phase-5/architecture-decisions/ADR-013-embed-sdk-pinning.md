# ADR-013: Pin the embed SDK independently of the vendor's current recommendation

- **Status:** Accepted, implementation complete, real-instance confirmation BLOCKED
- **Date:** Phase 5, Stage 5.5
- **Supersedes:** none
- **Related:** ADR-011 (adapter boundary and capability gates), ADR-012 (embed token and signing-key
  lifecycle), `docs/phase-5/sdk-compatibility.md`, `docs/phase-5/api-contract.md`

## Context

The embedded builder is loaded into a customer's browser by the vendor's Embed SDK. Two independent
versions have to agree for the iframe to work: the Activepieces **server** (pinned here at `0.95.0`
by the deployment) and the **SDK** (a JavaScript asset fetched from the vendor's CDN at runtime).

Three facts constrained the choice:

1. The vendor's Embed Builder documentation recommends an SDK version, but the documentation tracks the
   vendor's latest release, not the release this deployment runs.
2. The SDK changelog states that each SDK version requires a server release containing a specific
   change. That is a _forward_ requirement: it tells you the minimum server for an SDK, not which SDK
   an older server supports.
3. This deployment has no embed entitlement, so the compatibility question cannot be settled the only
   way that settles it — by exchanging a real token against a real instance and rendering the builder.

## Decision

Pin the SDK to `0.17.0` and derive that pin from the server, not from the documentation:

- the shipped `0.95.0` web bundle was inspected and contains the SDK options introduced in `0.17.0`
  (`hideReplaceConnection`, `hideConnections`), so the server side of every option this integration
  uses already exists in the pinned server;
- `0.17.0` is therefore the newest SDK whose required server capability is demonstrably present;
- the version is a module constant (`PINNED_EMBED_SDK_VERSION`), the URL builder accepts **only** an
  exact `major.minor.patch`, and no caller can supply a URL.

The pin is enforced at three points: the constant, the URL builder's exact-version check, and the
`data-ap-embed-sdk` marker that prevents a second, possibly different, load per document.

## Alternatives considered

**Follow the documented recommendation (a newer SDK).** Rejected. It would mean shipping an asset
whose server requirements cannot be verified on this deployment, and whose failure mode is an iframe
that loads and then misbehaves — indistinguishable, from a customer's seat, from a bug in our product.
Choosing a version because documentation says so is choosing not to know.

**Load the SDK from the vendor's floating URL (`latest`).** Rejected without discussion. A floating
asset is a supply-chain risk with a vendor-shaped facade: the code executed in our customers' browsers
would change without a commit, a review, or a test run.

**Bundle the SDK with our web application.** Rejected for now. It would remove the CDN dependency and
make the pin auditable in the repository, but it also means shipping a vendor artifact from our
origin, which the vendor's embedding terms do not clearly permit, and the commercial position is
already unresolved (§4 of the brief). Revisit only after the licence question is answered.

**Self-host a proxy for the SDK asset.** Rejected. It adds a public endpoint whose only function is to
serve third-party code, and the CSP would then trust our own origin for scripts — a strictly worse
posture for no gain over a pinned CDN URL.

## Consequences

**Security.** The browser trusts exactly one script origin (`cdn.activepieces.com`) and, in a
deployment without embedding configured, no script origin at all beyond the application's own policy.
`frame-src` is the single approved embed origin or `'none'`. No `async`, no `defer`, so the vendor's
documented load order holds.

**Operations.** An SDK upgrade is a code change with an ADR, not a configuration change and not a
runtime fetch. An emergency downgrade is likewise a commit. Nothing about the pinned version is
discoverable from an environment variable, which is deliberate: a version that can be changed without
a review is a version that will be changed during an incident.

**Licensing.** The pin says nothing about entitlement. A correctly pinned SDK on an unlicensed
deployment still refuses to mint a token, and the component still renders `licence_disabled`. Pinning
is necessary and nowhere near sufficient.

**Testing.** All loader properties are unit-tested without a browser or a licence (exact URL, no
`async`/`defer`, single injection, retryable failure, missing global, route allowlist). What cannot be
tested here is what actually matters commercially: that a real token, from a real server, drives a real
builder for an authorized project. That is Gate E, and it remains BLOCKED.

## Verification

| Property                                          | Test               | Result                 |
| ------------------------------------------------- | ------------------ | ---------------------- |
| Exact pinned URL, no `async`, no `defer`          | `P5-091`           | pass                   |
| Floating versions refused                         | `P5-012`           | pass                   |
| One injection per document                        | `P5-098`           | pass                   |
| Failure is retryable                              | `P5-097`           | pass                   |
| Asset present but global absent fails closed      | `P5-090`-adjacent  | pass                   |
| CSP `frame-src` restricted to the approved origin | `P5-110`, `P5-111` | pass                   |
| Real SDK against real server                      | `P5-090` full form | **BLOCKED_BY_LICENSE** |

Commands: `cd apps/web && pnpm --silent vitest run --config vitest.config.ts test/embed-sdk.test.ts`
(19 passing), `pnpm --silent typecheck`, `pnpm lint`.

## Status of the decision

Accepted and implemented. The compatibility **claim** is deliberately weaker than the decision: the
inference that `0.17.0` is supported by `0.95.0` rests on the presence of two options in the shipped
bundle, which is evidence that the server side exists, not evidence that an end-to-end session
succeeds. The real-instance confirmation is BLOCKED by the missing licence and by the missing public
embed origin, and this ADR will be amended — with a real token exchange as evidence — only when both
exist.
