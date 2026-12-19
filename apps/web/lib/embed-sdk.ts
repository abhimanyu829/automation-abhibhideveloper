/**
 * Activepieces embed SDK: pinning, loading, origin checks, and route allowlisting.
 *
 * Everything in this module is deliberately testable without a browser or a licence. The reason is
 * honest reporting: with the entitlement absent, the only thing that can be proven is that the
 * loader loads the exact pinned asset, that it cannot be pointed at an arbitrary origin, that a
 * second initialisation cannot happen, and that a route the vendor might hand back cannot become a
 * privileged request. None of that proves an iframe renders — that is Gate E, and it stays BLOCKED.
 *
 * Verified facts behind the constants below (see docs/phase-5/sdk-compatibility.md):
 *  - the shipped 0.95.0 web bundle contains the SDK options introduced in 0.17.0
 *    (`hideReplaceConnection`, `hideConnections`), so 0.17.0 is the newest version this server
 *    demonstrably supports;
 *  - the vendor documentation requires the SDK script to be loaded WITHOUT `async` or `defer`,
 *    because the component expects the global to exist when its own bundle runs.
 */

export const PINNED_EMBED_SDK_VERSION = '0.17.0';
export const EMBED_SDK_CDN_ORIGIN = 'https://cdn.activepieces.com';

/** Exact semantic version, no range, no tag, no build metadata: a floating URL is a supply-chain risk. */
const EXACT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

export type EmbedSdkRefusal =
  | 'SDK_VERSION_NOT_PINNED'
  | 'SDK_ORIGIN_INVALID'
  | 'EMBED_ORIGIN_NOT_CONFIGURED'
  | 'EMBED_ORIGIN_INVALID'
  | 'EMBED_ORIGIN_INSECURE'
  | 'SDK_LOAD_FAILED'
  | 'SDK_GLOBAL_MISSING';

export class EmbedSdkError extends Error {
  readonly code: EmbedSdkRefusal;

  constructor(code: EmbedSdkRefusal, message: string) {
    super(message);
    this.name = 'EmbedSdkError';
    this.code = code;
  }
}

/**
 * Builds the SDK asset URL for an exact version.
 *
 * A caller cannot pass a URL, only a version, so "load whatever the query string says" is not
 * expressible. `latest`, `0.17`, `^0.17.0`, and a full URL are all refused.
 */
export function buildEmbedSdkUrl(version: string = PINNED_EMBED_SDK_VERSION): string {
  if (!EXACT_VERSION.test(version)) {
    throw new EmbedSdkError(
      'SDK_VERSION_NOT_PINNED',
      `embed SDK version must be exact, received ${JSON.stringify(version)}`,
    );
  }
  return `${EMBED_SDK_CDN_ORIGIN}/sdk/embed/${version}.js`;
}

export interface EmbedOriginOptions {
  /** Refuse `http:` even for a syntactically valid origin. */
  readonly requireHttps: boolean;
}

/**
 * Normalises the configured embed origin, or returns null when it is unusable.
 *
 * An origin here is the iframe's origin and nothing else: a path, query, fragment, credentials, or
 * a non-http(s) scheme all mean the operator pasted something that is not an origin, and guessing
 * what they meant is how a wildcard policy gets written by accident.
 */
export function resolveEmbedOrigin(
  raw: string | undefined,
  options: EmbedOriginOptions,
): string | null {
  if (raw === undefined || raw.trim() === '') {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  if (options.requireHttps && parsed.protocol !== 'https:') {
    return null;
  }
  return parsed.origin;
}

/** Why an embed origin was refused, so a settings screen can say something truthful. */
export function explainEmbedOrigin(
  raw: string | undefined,
  options: EmbedOriginOptions,
): EmbedSdkRefusal | null {
  if (raw === undefined || raw.trim() === '') {
    return 'EMBED_ORIGIN_NOT_CONFIGURED';
  }
  if (resolveEmbedOrigin(raw, options) !== null) {
    return null;
  }
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return 'EMBED_ORIGIN_INVALID';
    }
    if (options.requireHttps && parsed.protocol !== 'https:') {
      return 'EMBED_ORIGIN_INSECURE';
    }
    return 'EMBED_ORIGIN_INVALID';
  } catch {
    return 'EMBED_ORIGIN_INVALID';
  }
}

/**
 * The narrowest shape of the vendor global this module is willing to touch.
 *
 * It is intentionally minimal: `init` is the only entry point used, and nothing here reaches into
 * iframe internals, DOM structure, or undocumented helpers. Options are forwarded verbatim so that
 * an unsupported option is the vendor's decision, not ours to reinterpret.
 */
export interface EmbedSdkGlobal {
  init(options: Readonly<Record<string, unknown>>): unknown;
}

export interface SdkDocument {
  querySelector(selector: string): unknown;
  createElement(tagName: 'script'): {
    src: string;
    async: boolean;
    defer: boolean;
    setAttribute(name: string, value: string): void;
    addEventListener(type: 'load' | 'error', listener: () => void, once?: boolean): void;
  };
  head: { appendChild(child: unknown): unknown } | null;
}

/**
 * Reads the SDK global out of an arbitrary object, or returns undefined.
 *
 * The argument is typed `unknown` because the only real argument is `window`, which TypeScript will
 * not accept as a hand-written shape: a global object has no properties in common with a structural
 * interface, and `Window & typeof globalThis` is not assignable to one. Taking a *reader* instead of
 * the object keeps the loader testable with a plain object and keeps this narrowing in one place.
 */
export function readEmbedSdkGlobal(source: unknown): EmbedSdkGlobal | undefined {
  if (typeof source !== 'object' || source === null) {
    return undefined;
  }
  const candidate = (source as { activepieces?: unknown }).activepieces;
  if (typeof candidate !== 'object' || candidate === null) {
    return undefined;
  }
  // A stub without `init` is not the SDK; treating it as one would fail later with a worse message.
  return typeof (candidate as { init?: unknown }).init === 'function'
    ? (candidate as EmbedSdkGlobal)
    : undefined;
}

/**
 * Loads the pinned SDK exactly once per document.
 *
 * Two properties matter more than speed:
 *  - the same URL is never injected twice, so two components mounting in the same tick cannot race;
 *  - `async` and `defer` are both false, as the vendor requires, because the SDK expects to run in
 *    document order relative to the component that consumes it.
 */
export function createEmbedSdkLoader(dependencies: {
  readonly document: SdkDocument;
  readonly readGlobal: () => EmbedSdkGlobal | undefined;
  readonly version?: string;
}) {
  const url = buildEmbedSdkUrl(dependencies.version);
  let pending: Promise<EmbedSdkGlobal> | null = null;

  return {
    url,
    load(): Promise<EmbedSdkGlobal> {
      const existing = dependencies.readGlobal();
      if (existing !== undefined) {
        return Promise.resolve(existing);
      }
      if (pending !== null) {
        return pending;
      }
      pending = new Promise<EmbedSdkGlobal>((resolve, reject) => {
        const marker = `script[data-ap-embed-sdk="${url}"]`;
        if (dependencies.document.querySelector(marker) !== null) {
          // A script element already exists but the global is absent: another loader is mid-flight or
          // the asset failed. Failing is correct; injecting a duplicate would race two SDK instances.
          pending = null;
          reject(
            new EmbedSdkError(
              'SDK_LOAD_FAILED',
              'the embed SDK script is already present but did not initialise',
            ),
          );
          return;
        }
        const script = dependencies.document.createElement('script');
        script.src = url;
        script.async = false;
        script.defer = false;
        script.setAttribute('data-ap-embed-sdk', url);
        // Deliberately no `crossorigin` guess and no integrity value we cannot compute at build time.
        script.addEventListener(
          'load',
          () => {
            const loaded = dependencies.readGlobal();
            if (loaded === undefined) {
              pending = null;
              reject(
                new EmbedSdkError(
                  'SDK_GLOBAL_MISSING',
                  'the embed SDK loaded but exposed no global',
                ),
              );
              return;
            }
            resolve(loaded);
          },
          true,
        );
        script.addEventListener(
          'error',
          () => {
            pending = null;
            reject(new EmbedSdkError('SDK_LOAD_FAILED', 'the embed SDK could not be loaded'));
          },
          true,
        );
        if (dependencies.document.head === null) {
          pending = null;
          reject(new EmbedSdkError('SDK_LOAD_FAILED', 'the document has no head element'));
          return;
        }
        dependencies.document.head.appendChild(script);
      });
      return pending;
    },
  };
}

/**
 * Route allowlist for the embedded builder.
 *
 * Only shapes the vendor documents are accepted, and every accepted route is a string we build from
 * validated parts — never a passthrough of whatever the iframe reported. Query parameters are not
 * preserved at all: on this integration, a query string is exactly how a project-scope parameter
 * would arrive.
 */
export type EmbedRoute =
  | { readonly kind: 'flows' }
  | { readonly kind: 'flow'; readonly flowId: string }
  | { readonly kind: 'runs' }
  | { readonly kind: 'run'; readonly runId: string };

const SEGMENT = /^[A-Za-z0-9_-]{8,64}$/u;

export function parseEmbedRoute(raw: string): EmbedRoute | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > 256) {
    return null;
  }
  // Absolute URLs, protocol-relative URLs, and anything with a scheme are refused outright.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(trimmed) || trimmed.startsWith('//')) {
    return null;
  }
  // A query or fragment is refused rather than stripped: silently dropping it would make the SaaS
  // URL disagree with what the user actually asked for.
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return null;
  }
  const parts = trimmed.replace(/^\/+/u, '').split('/');
  if (parts.length === 1 && parts[0] === 'flows') {
    return { kind: 'flows' };
  }
  if (parts.length === 1 && parts[0] === 'runs') {
    return { kind: 'runs' };
  }
  if (parts.length === 2 && parts[0] === 'flows' && SEGMENT.test(parts[1] ?? '')) {
    return { kind: 'flow', flowId: parts[1] as string };
  }
  if (parts.length === 2 && parts[0] === 'runs' && SEGMENT.test(parts[1] ?? '')) {
    return { kind: 'run', runId: parts[1] as string };
  }
  return null;
}

/** The canonical route string for an allowlisted route. */
export function formatEmbedRoute(route: EmbedRoute): string {
  switch (route.kind) {
    case 'flows':
      return '/flows';
    case 'runs':
      return '/runs';
    case 'flow':
      return `/flows/${route.flowId}`;
    case 'run':
      return `/runs/${route.runId}`;
  }
}

/** A stable key for comparing routes without re-parsing, used to prevent navigation loops. */
export function embedRouteKey(route: EmbedRoute | null): string {
  return route === null ? 'invalid' : formatEmbedRoute(route);
}

/**
 * The states a customer can actually see, and the sentence they see.
 *
 * `licence_disabled` is first because it is what this deployment shows today. None of these strings
 * promise work that has not happened; `unavailable` never says "temporarily" unless an operator set
 * that expectation.
 */
export type EmbedState =
  | 'licence_disabled'
  | 'permission_denied'
  | 'session_expired'
  | 'vendor_unavailable'
  | 'version_incompatible'
  | 'origin_not_configured'
  | 'loading'
  | 'ready';

export interface EmbedStateCopy {
  readonly title: string;
  readonly detail: string;
  readonly retryable: boolean;
}

export function describeEmbedState(state: EmbedState): EmbedStateCopy {
  switch (state) {
    case 'licence_disabled':
      return {
        title: 'Workflow builder is not enabled',
        detail:
          'The automation builder requires an Activepieces embedding licence that this deployment does not have.',
        retryable: false,
      };
    case 'permission_denied':
      return {
        title: 'You do not have access to this workspace’s builder',
        detail: 'Ask a workspace administrator to review your role.',
        retryable: false,
      };
    case 'session_expired':
      return {
        title: 'Your session expired',
        detail: 'Sign in again to continue.',
        retryable: true,
      };
    case 'vendor_unavailable':
      return {
        title: 'The automation service is unreachable',
        detail: 'Your workflows are unaffected. Try again in a moment.',
        retryable: true,
      };
    case 'version_incompatible':
      return {
        title: 'This builder version is not supported',
        detail: 'The automation service is running a release this application does not support.',
        retryable: false,
      };
    case 'origin_not_configured':
      return {
        title: 'The builder is not configured for this environment',
        detail: 'No approved embed origin is set, so the builder cannot be displayed.',
        retryable: false,
      };
    case 'loading':
      return {
        title: 'Loading the builder',
        detail: 'This usually takes a few seconds.',
        retryable: false,
      };
    case 'ready':
      return { title: 'Builder ready', detail: '', retryable: false };
  }
}

/** Maps a stable API error code to the state a customer should see. Never exposes the raw code. */
export function embedStateForErrorCode(code: string): EmbedState {
  switch (code) {
    case 'ACTIVEPIECES_FEATURE_NOT_LICENSED':
      return 'licence_disabled';
    case 'WORKSPACE_ACCESS_DENIED':
    case 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE':
      return 'permission_denied';
    case 'ACTIVEPIECES_VERSION_INCOMPATIBLE':
      return 'version_incompatible';
    case 'ACTIVEPIECES_UNAVAILABLE':
    case 'ACTIVEPIECES_TIMEOUT':
      return 'vendor_unavailable';
    case 'SESSION_EXPIRED':
    case 'AUTH_REQUIRED':
      return 'session_expired';
    default:
      return 'vendor_unavailable';
  }
}
