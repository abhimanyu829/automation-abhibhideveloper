'use client';

import { useCallback, useEffect, useState } from 'react';
import type { PlatformStatus } from '@saas/contracts';
import { createApiClient, type ApiClient, type ApiClientError } from '@/lib/api-client';
import { readWebConfig } from '@/lib/env';
import { PLATFORM_STATE_DESCRIPTIONS, readPlatformStatus } from '@/lib/platform-status';
import { StatusBadge } from './status-badge';

type LoadState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly status: PlatformStatus }
  | { readonly kind: 'error'; readonly failure: ApiClientError };

/**
 * Default client is created lazily so importing this module never reads the
 * environment or throws during a production build's analysis pass.
 */
let cachedDefaultClient: ApiClient | null = null;

function getDefaultClient(): ApiClient {
  if (cachedDefaultClient === null) {
    const config = readWebConfig();
    cachedDefaultClient = createApiClient({
      baseUrl: config.apiBaseUrl,
      timeoutMs: config.apiTimeoutMs,
    });
  }
  return cachedDefaultClient;
}

export interface PlatformStatusCardProps {
  /** Injected client, used by tests. Defaults to the configured browser client. */
  readonly client?: ApiClient;
}

/**
 * Live platform status.
 *
 * This is the only interactive element in Phase 1, and it is real: it performs
 * an actual request to the API's readiness endpoint. There are no placeholder
 * controls anywhere in this UI.
 */
export function PlatformStatusCard({ client }: PlatformStatusCardProps) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState({ kind: 'loading' });

    void (async () => {
      const activeClient = client ?? getDefaultClient();
      const result = await readPlatformStatus(activeClient);
      if (cancelled) {
        return;
      }
      if (result.failure === null) {
        setState({ kind: 'ready', status: result.status });
      } else {
        setState({ kind: 'error', failure: result.failure });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [client, reloadToken]);

  const retry = useCallback(() => {
    setReloadToken((token) => token + 1);
  }, []);

  return (
    <div aria-live="polite" role="status" className="flex flex-col gap-3">
      {state.kind === 'loading' ? <LoadingState /> : null}
      {state.kind === 'ready' ? <ReadyState status={state.status} /> : null}
      {state.kind === 'error' ? <ErrorState failure={state.failure} onRetry={retry} /> : null}
    </div>
  );
}

function LoadingState() {
  return (
    <div className="flex items-center gap-3">
      <span
        aria-hidden="true"
        className="h-3 w-3 animate-pulse rounded-full bg-[var(--color-ink-muted)]"
      />
      <p className="m-0 text-sm text-[var(--color-ink-muted)]">Checking platform status…</p>
    </div>
  );
}

function ReadyState({ status }: { readonly status: PlatformStatus }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge state={status.state} />
        <span className="text-sm text-[var(--color-ink-muted)]">
          {status.totalDependencies === 0
            ? 'No dependency detail is exposed to the browser.'
            : `${status.healthyDependencies} of ${status.totalDependencies} required services healthy`}
        </span>
      </div>
      <p className="m-0 text-sm text-[var(--color-ink-muted)]">
        {PLATFORM_STATE_DESCRIPTIONS[status.state]}
      </p>
      <dl className="m-0 grid grid-cols-1 gap-2 text-xs text-[var(--color-ink-muted)] sm:grid-cols-2">
        <div>
          <dt className="font-medium">API version</dt>
          <dd className="m-0 font-mono">{status.apiVersion ?? 'unknown'}</dd>
        </div>
        <div>
          <dt className="font-medium">Checked</dt>
          <dd className="m-0 font-mono">{formatTime(status.checkedAt)}</dd>
        </div>
      </dl>
    </div>
  );
}

function ErrorState({
  failure,
  onRetry,
}: {
  readonly failure: ApiClientError;
  readonly onRetry: () => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <StatusBadge state="unreachable" />
        <span className="text-sm text-[var(--color-ink-muted)]">{failure.code}</span>
      </div>
      <p className="m-0 text-sm">{failure.message}</p>
      {failure.requestId === null ? null : (
        <p className="m-0 text-xs text-[var(--color-ink-muted)]">
          Request reference: <code className="font-mono">{failure.requestId}</code>
        </p>
      )}
      <div>
        <button
          type="button"
          onClick={onRetry}
          className="rounded-md bg-[var(--color-ink)] px-3 py-1.5 text-sm font-medium text-white hover:opacity-90"
        >
          Retry
        </button>
      </div>
    </div>
  );
}

function formatTime(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) {
    return 'unknown';
  }
  return `${parsed.toISOString().slice(11, 19)} UTC`;
}
