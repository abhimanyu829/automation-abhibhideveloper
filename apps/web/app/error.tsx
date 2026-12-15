'use client';

/**
 * Route-level error boundary.
 *
 * The raw error is never rendered: React error objects can carry internal
 * component names, request URLs, and server messages. The user gets a stable
 * message and a recovery action; the digest is surfaced for support correlation.
 */
export interface RouteErrorProps {
  readonly error: Error & { readonly digest?: string };
  readonly reset: () => void;
}

export default function RouteError({ error, reset }: RouteErrorProps) {
  return (
    <div className="flex flex-col gap-3" role="alert">
      <h1 className="m-0 text-2xl font-semibold tracking-tight">Something went wrong</h1>
      <p className="m-0 max-w-xl text-sm text-[var(--color-ink-muted)]">
        This page could not be rendered. You can try again; if the problem continues, quote the
        reference below to support.
      </p>
      {error.digest === undefined ? null : (
        <p className="m-0 text-xs text-[var(--color-ink-muted)]">
          Reference: <code className="font-mono">{error.digest}</code>
        </p>
      )}
      <div>
        <button
          type="button"
          onClick={reset}
          className="rounded-md bg-[var(--color-ink)] px-3 py-1.5 text-sm font-medium text-white hover:opacity-90"
        >
          Try again
        </button>
      </div>
    </div>
  );
}
