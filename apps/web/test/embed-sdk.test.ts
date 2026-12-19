import { describe, expect, it } from 'vitest';
import { buildContentSecurityPolicy } from '../next.config';
import {
  EMBED_SDK_CDN_ORIGIN,
  PINNED_EMBED_SDK_VERSION,
  buildEmbedSdkUrl,
  createEmbedSdkLoader,
  describeEmbedState,
  embedStateForErrorCode,
  explainEmbedOrigin,
  formatEmbedRoute,
  parseEmbedRoute,
  readEmbedSdkGlobal,
  resolveEmbedOrigin,
  type SdkDocument,
} from '../lib/embed-sdk';

/**
 * Stage 5.5 — embed SDK and CSP, tested where they are actually testable without an entitlement.
 *
 * What this file can prove: the loader loads the exact pinned asset and nothing else, an unapproved
 * origin cannot reach the iframe policy, a second initialisation cannot happen, and only documented
 * route shapes survive parsing. What it cannot prove, and does not claim: that a real iframe renders
 * a real project. That is Gate E, BLOCKED on the licence and a staging origin.
 */

describe('SDK pinning', () => {
  it('P5-091 builds the exact pinned asset URL and nothing else', () => {
    expect(PINNED_EMBED_SDK_VERSION).toBe('0.17.0');
    expect(buildEmbedSdkUrl()).toBe('https://cdn.activepieces.com/sdk/embed/0.17.0.js');
  });

  it('P5-092 refuses a floating or injected version', () => {
    for (const version of [
      'latest',
      '0.17',
      '^0.17.0',
      '~0.17.0',
      '0.17.x',
      '',
      ' 0.17.0',
      '0.17.0.js',
      '0.17.0?x=1',
      'https://evil.test/sdk.js',
    ]) {
      expect(() => buildEmbedSdkUrl(version), version).toThrow(/must be exact/u);
    }
  });
});

describe('embed origin', () => {
  const https = { requireHttps: true };

  it('P5-109 accepts only a bare https origin in production', () => {
    expect(resolveEmbedOrigin('https://automation.example.com', https)).toBe(
      'https://automation.example.com',
    );
    expect(resolveEmbedOrigin('https://automation.example.com/', https)).toBe(
      'https://automation.example.com',
    );
    expect(resolveEmbedOrigin('https://automation.example.com:8443', https)).toBe(
      'https://automation.example.com:8443',
    );
  });

  it('P5-112 refuses an insecure origin where HTTPS is required', () => {
    expect(resolveEmbedOrigin('http://automation.example.com', https)).toBeNull();
    expect(explainEmbedOrigin('http://automation.example.com', https)).toBe(
      'EMBED_ORIGIN_INSECURE',
    );
    // Development, where the app itself is served over http, may use http.
    expect(resolveEmbedOrigin('http://127.0.0.1:8080', { requireHttps: false })).toBe(
      'http://127.0.0.1:8080',
    );
  });

  it('P5-108 refuses anything that is not an origin', () => {
    for (const raw of [
      'https://automation.example.com/embed',
      'https://automation.example.com/?project=other',
      'https://automation.example.com/#/flows',
      'https://user:pass@automation.example.com',
      'ftp://automation.example.com',
      'javascript:alert(1)',
      'not a url',
      '',
    ]) {
      expect(resolveEmbedOrigin(raw, https), raw).toBeNull();
    }
    expect(explainEmbedOrigin('', https)).toBe('EMBED_ORIGIN_NOT_CONFIGURED');
    expect(explainEmbedOrigin(undefined, https)).toBe('EMBED_ORIGIN_NOT_CONFIGURED');
  });
});

interface FakeScript {
  src: string;
  async: boolean;
  defer: boolean;
  attributes: Map<string, string>;
  fire(type: 'load' | 'error'): void;
}

function fakeDocument(existingSelector: string | null = null) {
  const created: FakeScript[] = [];
  const listeners = new Map<FakeScript, { load: Array<() => void>; error: Array<() => void> }>();
  const document: SdkDocument = {
    querySelector: (selector) => (selector === existingSelector ? { tagName: 'SCRIPT' } : null),
    createElement: () => {
      const script: FakeScript = {
        src: '',
        async: true,
        defer: true,
        attributes: new Map(),
        fire(type) {
          for (const listener of listeners.get(script)?.[type] ?? []) {
            listener();
          }
        },
      };
      listeners.set(script, { load: [], error: [] });
      created.push(script);
      return {
        get src() {
          return script.src;
        },
        set src(value: string) {
          script.src = value;
        },
        get async() {
          return script.async;
        },
        set async(value: boolean) {
          script.async = value;
        },
        get defer() {
          return script.defer;
        },
        set defer(value: boolean) {
          script.defer = value;
        },
        setAttribute: (name: string, value: string) => {
          script.attributes.set(name, value);
        },
        addEventListener: (type: 'load' | 'error', listener: () => void) => {
          listeners.get(script)?.[type].push(listener);
        },
      };
    },
    head: { appendChild: () => undefined },
  };
  return { document, created };
}

describe('SDK loader', () => {
  it('P5-091 injects the pinned URL without async or defer', async () => {
    const { document, created } = fakeDocument();
    // The global arrives after the script loads, so the reader is what changes, not the binding: a
    // `let` here would be a mutable capture the loader could observe mid-flight.
    const holder: { sdk?: unknown } = {};
    const loader = createEmbedSdkLoader({
      document,
      readGlobal: () => readEmbedSdkGlobal(holder.sdk),
    });
    const promise = loader.load();
    expect(created).toHaveLength(1);
    expect(created[0]?.src).toBe('https://cdn.activepieces.com/sdk/embed/0.17.0.js');
    // The vendor requires ordered execution; `async` would let the component run before the global.
    expect(created[0]?.async).toBe(false);
    expect(created[0]?.defer).toBe(false);
    expect(created[0]?.attributes.get('data-ap-embed-sdk')).toBe(buildEmbedSdkUrl());

    holder.sdk = { activepieces: { init: () => undefined } };
    created[0]?.fire('load');
    await expect(promise).resolves.toBe((holder.sdk as { activepieces: unknown }).activepieces);
  });

  it('P5-098 cannot inject a second script for concurrent loads', async () => {
    const { document, created } = fakeDocument();
    const sdkGlobal = { activepieces: { init: () => undefined } };
    const loader = createEmbedSdkLoader({
      document,
      readGlobal: () => readEmbedSdkGlobal(sdkGlobal),
    });
    const [first, second] = await Promise.all([loader.load(), loader.load()]);
    expect(first).toBe(second);
    expect(created).toHaveLength(0);
  });

  it('P5-097 reports a load failure instead of leaving the caller hanging', async () => {
    const { document, created } = fakeDocument();
    const loader = createEmbedSdkLoader({ document, readGlobal: () => undefined });
    const promise = loader.load();
    created[0]?.fire('error');
    await expect(promise).rejects.toMatchObject({ code: 'SDK_LOAD_FAILED' });
    // A failed load can be retried; a poisoned pending promise cannot.
    const retry = loader.load();
    expect(created).toHaveLength(2);
    created[1]?.fire('error');
    await expect(retry).rejects.toMatchObject({ code: 'SDK_LOAD_FAILED' });
  });

  it('refuses when the script exists but the global does not', async () => {
    const url = buildEmbedSdkUrl();
    const { document } = fakeDocument(`script[data-ap-embed-sdk="${url}"]`);
    const loader = createEmbedSdkLoader({ document, readGlobal: () => undefined });
    await expect(loader.load()).rejects.toMatchObject({ code: 'SDK_LOAD_FAILED' });
  });

  it('refuses when the asset loads but exposes nothing', async () => {
    const { document, created } = fakeDocument();
    const loader = createEmbedSdkLoader({ document, readGlobal: () => undefined });
    const promise = loader.load();
    created[0]?.fire('load');
    await expect(promise).rejects.toMatchObject({ code: 'SDK_GLOBAL_MISSING' });
  });
});

describe('route allowlist', () => {
  it('P5-116/P5-117/P5-118/P5-123 accepts the documented shapes', () => {
    expect(parseEmbedRoute('/flows')).toEqual({ kind: 'flows' });
    expect(parseEmbedRoute('flows')).toEqual({ kind: 'flows' });
    expect(parseEmbedRoute('/runs')).toEqual({ kind: 'runs' });
    expect(parseEmbedRoute('/flows/abcDEF123456')).toEqual({
      kind: 'flow',
      flowId: 'abcDEF123456',
    });
    expect(parseEmbedRoute('/runs/abcDEF123456')).toEqual({ kind: 'run', runId: 'abcDEF123456' });
    expect(formatEmbedRoute({ kind: 'flows' })).toBe('/flows');
  });

  it('P5-121/P5-122/P5-182 rejects anything that could change project scope or escape', () => {
    for (const raw of [
      '/flows?projectId=someone-elses',
      '/flows#/settings',
      'https://elsewhere.test/flows',
      '//elsewhere.test/flows',
      'javascript:alert(1)',
      '/other/project-scope/flows',
      '/flows/short',
      '/flows/abcDEF123456/edit',
      '/settings',
      'a'.repeat(257),
    ]) {
      expect(parseEmbedRoute(raw), raw).toBeNull();
    }
  });
});

describe('customer-facing states', () => {
  it('P5-106 shows a truthful licence-disabled state by default', () => {
    const copy = describeEmbedState(embedStateForErrorCode('ACTIVEPIECES_FEATURE_NOT_LICENSED'));
    expect(copy.title).toContain('not enabled');
    expect(copy.detail).toContain('licence');
    expect(copy.retryable).toBe(false);
    // The licence is the reason, so no generic "something went wrong" is shown.
    expect(copy.detail).not.toContain('unexpected');
  });

  it('P5-107 distinguishes an incompatible release from an outage', () => {
    expect(embedStateForErrorCode('ACTIVEPIECES_VERSION_INCOMPATIBLE')).toBe(
      'version_incompatible',
    );
    expect(embedStateForErrorCode('ACTIVEPIECES_UNAVAILABLE')).toBe('vendor_unavailable');
    expect(describeEmbedState('version_incompatible').retryable).toBe(false);
    expect(describeEmbedState('vendor_unavailable').retryable).toBe(true);
  });

  it('denies an unauthorized workspace without hinting at what exists', () => {
    const copy = describeEmbedState(embedStateForErrorCode('WORKSPACE_ACCESS_DENIED'));
    expect(copy.title).toContain('access');
    expect(copy.detail).not.toContain('project');
  });

  it('never surfaces a raw error code to the customer', () => {
    for (const state of [
      'licence_disabled',
      'permission_denied',
      'session_expired',
      'vendor_unavailable',
      'version_incompatible',
      'origin_not_configured',
    ] as const) {
      const copy = describeEmbedState(state);
      expect(copy.title).not.toMatch(/ACTIVEPIECES_/u);
      expect(copy.detail).not.toMatch(/ACTIVEPIECES_/u);
    }
  });
});

describe('content security policy', () => {
  it('P5-110/P5-111 keeps frame-src closed when no embed origin is configured', () => {
    const csp = buildContentSecurityPolicy('https://api.example.com', true, null);
    expect(csp).toContain("frame-src 'none'");
    expect(csp).not.toContain(EMBED_SDK_CDN_ORIGIN);
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('P5-110 allows exactly the approved origin, plus the pinned SDK script origin', () => {
    const csp = buildContentSecurityPolicy(
      'https://api.example.com',
      true,
      'https://automation.example.com',
    );
    expect(csp).toContain('frame-src https://automation.example.com');
    expect(csp).toContain(`script-src 'self' 'unsafe-inline' ${EMBED_SDK_CDN_ORIGIN}`);
    // No wildcard anywhere, and the API origin is still the only connect target.
    expect(csp).not.toContain('*');
    expect(csp).toContain("connect-src 'self' https://api.example.com");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('P5-184 never relaxes frame-ancestors or object-src for the builder', () => {
    const csp = buildContentSecurityPolicy(
      'https://api.example.com',
      true,
      'https://automation.example.com',
    );
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).not.toContain('unsafe-eval');
  });
});
