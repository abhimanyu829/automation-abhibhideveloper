# Phase 5 — Embed SDK compatibility

**Pinned SDK: `0.17.0`. Pinned server: `0.95.0` (`sha256:bd0e6e93…5eb1adf39`).**

The pin is a decision, not a transcription of the vendor's current documentation. This document
records what was verified, how, and what remains unproven.

## 1. Why this needs its own document

The Embed Builder documentation recommends an SDK version. The SDK changelog states that each version
requires a server release containing a specific change. Neither statement tells us which SDK a _0.95.0
server_ actually supports: the documentation tracks the latest release, and this deployment is pinned
to an older one. Taking the documented recommendation would mean shipping an SDK whose requirements
the server may not meet — and the failure mode would be an iframe that loads and then behaves
undefinedly, which is the worst kind of integration bug to explain to a customer.

So the version was chosen from the server, not from the documentation.

## 2. What was verified, and how

Evidence classes follow `pre-implementation-audit.md` §0.

| Claim                                                                                                       | Class               | Method                                                                                                            |
| ----------------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------- |
| The deployed image is `ghcr.io/activepieces/activepieces:0.95.0`                                            | OBSERVED            | Compose configuration and image digest of the running container                                                   |
| The shipped 0.95.0 web bundle contains `hideReplaceConnection`                                              | READ FROM IMAGE     | String search of the shipped, minified web assets                                                                 |
| The shipped 0.95.0 web bundle contains `hideConnections`                                                    | READ FROM IMAGE     | Same                                                                                                              |
| Both options are SDK **0.17.0** additions                                                                   | DOCUMENTED (VENDOR) | SDK changelog                                                                                                     |
| 0.17.0 therefore does not require a server feature that 0.95.0 lacks, for the options this integration uses | INFERRED            | The two options exist in the 0.95.0 bundle, so the server side of those options predates or coincides with 0.17.0 |
| The SDK must be loaded without `async` or `defer`                                                           | DOCUMENTED (VENDOR) | Embedding documentation                                                                                           |
| A 0.17.0 SDK drives a real 0.95.0 builder for an authorized project                                         | **NOT VERIFIED**    | Requires a licence and a public embed origin; Gate E is BLOCKED                                                   |

The inference in row 5 is the weakest link and is labelled as such. It is sufficient to _build_ the
loader behind a closed gate; it is not sufficient to declare compatibility, and Gate E stays BLOCKED
until a licensed instance exchanges a real token and renders a real builder.

## 3. What the pin actually enforces

`apps/web/lib/embed-sdk.ts`:

- `PINNED_EMBED_SDK_VERSION = '0.17.0'`, `EMBED_SDK_CDN_ORIGIN = 'https://cdn.activepieces.com'`;
- `buildEmbedSdkUrl(version = PINNED_EMBED_SDK_VERSION)` accepts **only** an exact
  `major.minor.patch`. `latest`, `0.17`, `^0.17.0`, `~0.17.0`, `*`, whitespace, and a full URL are all
  refused with `SDK_VERSION_NOT_PINNED`. A caller cannot pass a URL at all, only a version, so
  "load whatever the query string says" is not expressible;
- the loader sets `async = false` and `defer = false` explicitly, and marks the injected element with
  `data-ap-embed-sdk="<url>"` so a second load can detect an in-flight or failed predecessor instead
  of injecting a duplicate;
- the same URL is never injected twice per document (`P5-098`), and a failure is retryable rather than
  leaving a poisoned pending promise (`P5-097`);
- if the asset loads but exposes no `activepieces` global — or a global without `init` — the loader
  fails with `SDK_GLOBAL_MISSING` rather than calling into a stub (`P5-090`-adjacent behaviour).

There is deliberately no `crossorigin` guess and no `integrity` value: an SRI hash that cannot be
computed at build time would be a decorative attribute, and a wrong one would block the asset silently.

## 4. Server-side counterpart

The SaaS never loads the SDK; only the browser does. The server's role is to hand the component an
approved origin and, on a licensed deployment, a short-lived token:

- `instanceUrl` = `status.embed.origin`, derived from `ACTIVEPIECES_PUBLIC_EMBED_URL` and reduced to
  an origin. A path or query in that variable is refused at startup rather than forwarded;
- `jwtToken` = `POST …/activepieces/embed-session`, RS256, `kid` in the header, TTL 180 s by default
  (30–600 accepted). See `embed-authentication.md`;
- the SDK is never given an internal service URL, a platform API key, or a signing key.

## 5. CSP

`apps/web/next.config.ts` builds the policy from the _same_ resolved origin the component uses:

- `frame-src` is that origin, or `'none'` when no embed origin is configured;
- `script-src` gains `https://cdn.activepieces.com` only when an embed origin is configured;
- `frame-ancestors 'none'` and no `unsafe-eval` in production.

A deployment without embedding therefore cannot frame anything at all, which is the correct default
for a product whose builder is licence-gated.

## 6. Upgrade procedure

Upgrading either side is a two-part, explicitly approved change:

1. Re-verify the server image digest and the SDK asset together, on a licensed instance, with a real
   token exchange (`P5-090`, `P5-011`, `P5-012`).
2. Change `PINNED_ACTIVEPIECES_VERSION` and `PINNED_EMBED_SDK_VERSION` in the same commit as a new
   ADR, and update this document's evidence table rather than its conclusions.

Do not bump the SDK to "the latest" to fix an embed problem: the pin exists precisely so that a
client-side failure is not silently redefined as a vendor upgrade.

## 7. Known limitations

- No iframe has been rendered against a licensed instance; that is Gate E and it is BLOCKED.
- `readEmbedSdkGlobal` narrows the global by shape, which proves the object _looks_ like the SDK, not
  that it is the pinned asset's SDK. Integrity of the asset rests on the URL pin and on CSP, not on a
  runtime check.
- The loader does not attempt to detect a _different_ SDK version already present on the page from an
  earlier deployment. In this application that cannot happen (single loader, single version, keyed
  component), but a future multi-tenant shell that loads the SDK elsewhere would need that check.
