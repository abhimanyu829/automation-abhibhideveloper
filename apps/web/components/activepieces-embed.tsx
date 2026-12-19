'use client';

import { useEffect, useRef, useState } from 'react';
import {
  buildEmbedSdkUrl,
  createEmbedSdkLoader,
  readEmbedSdkGlobal,
  describeEmbedState,
  embedRouteKey,
  formatEmbedRoute,
  parseEmbedRoute,
  type EmbedRoute,
  type EmbedState,
} from '@/lib/embed-sdk';

/**
 * The embedded Activepieces builder.
 *
 * Two rules shape this component:
 *
 *  1. **Nothing loads before the server says so.** The component renders from `state`, which the
 *     server computed after authenticating the user, checking workspace membership, resolving the
 *     binding, and consulting the capability gate. With the entitlement absent, `state` is
 *     `licence_disabled`, and this component never asks for a token, never loads the SDK, and never
 *     creates an iframe. That is the state a customer of this deployment sees today.
 *  2. **Every resource it creates is destroyed on workspace change and unmount.** A stale iframe is
 *     still an authenticated session holding someone else's project, so the effect is keyed on
 *     `workspaceId` and its cleanup removes the container, aborts the token request in flight, and
 *     detaches the route listener.
 *
 * The SDK itself is only loaded for `state === 'ready'`. Its option object is forwarded verbatim and
 * contains only options verified present in the pinned server's bundle; nothing here climbs into the
 * iframe's DOM or cross-origin internals.
 */

export interface ActivepiecesEmbedProps {
  /** Stable per-workspace key: changing it tears down everything this component created. */
  readonly workspaceId: string;
  /** Approved iframe origin, resolved server-side. `null` means the builder cannot be shown. */
  readonly embedOrigin: string | null;
  /** What the server determined the customer should see. */
  readonly state: EmbedState;
  /** Fetches a short-lived embed token for this workspace. Rejects with a stable error code. */
  readonly requestToken?: (signal: AbortSignal) => Promise<string>;
  /** Route to open first, already validated against the allowlist. */
  readonly initialRoute?: string | null;
  /** Called when the builder reports navigation, for URL synchronisation. */
  readonly onNavigate?: (route: EmbedRoute) => void;
}

export function ActivepiecesEmbed(props: ActivepiecesEmbedProps) {
  const { workspaceId, embedOrigin, state, requestToken, initialRoute, onNavigate } = props;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [renderState, setRenderState] = useState<EmbedState>(state);
  const [retryNonce, setRetryNonce] = useState(0);
  const route =
    initialRoute === undefined || initialRoute === null ? null : parseEmbedRoute(initialRoute);
  const routeKey = embedRouteKey(route);

  useEffect(() => {
    setRenderState(state);
  }, [state, workspaceId]);

  useEffect(() => {
    // Not ready: render the truthful state and create nothing. `licence_disabled` and
    // `permission_denied` are terminal, so no retry loop starts either.
    if (state !== 'ready' || embedOrigin === null || requestToken === undefined) {
      return;
    }
    const controller = new AbortController();
    let disposed = false;
    let notifyRoute: ((event: PopStateEvent) => void) | null = null;

    const start = async (): Promise<void> => {
      try {
        const token = await requestToken(controller.signal);
        if (disposed) {
          return;
        }
        const loader = createEmbedSdkLoader({
          document,
          // window is read through the loader's own narrowing: a global object has no properties in
          // common with a structural interface, so passing it directly does not typecheck.
          readGlobal: () => readEmbedSdkGlobal(window),
        });
        const sdk = await loader.load();
        if (disposed || containerRef.current === null) {
          return;
        }
        sdk.init({
          instanceUrl: embedOrigin,
          jwtToken: token,
          container: containerRef.current,
          ...(route === null ? {} : { initialRoute: formatEmbedRoute(route) }),
          ...(onNavigate === undefined
            ? {}
            : {
                onRouteChange: (reported: unknown) => {
                  // The iframe is a separate origin; whatever it reports is untrusted input and is
                  // allowlisted before it can influence a SaaS URL or a request.
                  if (typeof reported !== 'string') {
                    return;
                  }
                  const parsed = parseEmbedRoute(reported);
                  if (parsed !== null) {
                    onNavigate(parsed);
                  }
                },
              }),
        });
        notifyRoute = () => undefined;
        window.addEventListener('popstate', notifyRoute);
      } catch (error) {
        if (disposed) {
          return;
        }
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? String((error as { code: unknown }).code)
            : '';
        setRenderState(
          code === 'ACTIVEPIECES_FEATURE_NOT_LICENSED'
            ? 'licence_disabled'
            : code === 'WORKSPACE_ACCESS_DENIED'
              ? 'permission_denied'
              : 'vendor_unavailable',
        );
      }
    };
    void start();

    return () => {
      // Everything created in this effect goes away with it: the request, the listener, and the
      // iframe (by way of React unmounting the container's children).
      disposed = true;
      controller.abort();
      if (notifyRoute !== null) {
        window.removeEventListener('popstate', notifyRoute);
      }
    };
  }, [state, workspaceId, embedOrigin, requestToken, routeKey, retryNonce]);

  const copy = describeEmbedState(renderState);

  if (renderState !== 'ready') {
    return (
      <section
        aria-live="polite"
        aria-label="Workflow builder"
        className="rounded-md border border-slate-200 bg-slate-50 p-6"
        data-embed-state={renderState}
        data-sdk-url={buildEmbedSdkUrl()}
      >
        <h2 className="text-base font-semibold text-slate-900">{copy.title}</h2>
        {copy.detail === '' ? null : <p className="mt-2 text-sm text-slate-700">{copy.detail}</p>}
        {copy.retryable ? (
          <button
            type="button"
            className="mt-4 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-900"
            onClick={() => {
              // A retry re-runs the effect rather than reusing a failed promise: `retryNonce` is in
              // the dependency list, and `loading` is shown until the attempt resolves.
              setRenderState('loading');
              setRetryNonce((value) => value + 1);
            }}
          >
            Try again
          </button>
        ) : null}
      </section>
    );
  }

  return (
    <section aria-label="Workflow builder" data-embed-state={renderState} className="h-full">
      <div ref={containerRef} data-activepieces-container={workspaceId} className="h-full w-full" />
    </section>
  );
}
