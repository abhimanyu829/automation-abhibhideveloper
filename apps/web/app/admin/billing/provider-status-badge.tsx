import type { ProviderStatusDto } from '@saas/contracts';

/**
 * Shows only whether the payment provider is configured, and its mode. The status DTO carries no
 * credential value or reference, and this component renders nothing beyond those three fields.
 */
export function ProviderStatusBadge({ status }: { readonly status: ProviderStatusDto | null }) {
  if (status === null) {
    return (
      <span className="rounded-md border border-[var(--color-border-subtle)] px-2 py-1 text-xs text-[var(--color-ink-muted)]">
        Payment provider: status unavailable
      </span>
    );
  }
  const configured = status.status === 'configured';
  return (
    <span
      className={`rounded-md border px-2 py-1 text-xs ${
        configured
          ? 'border-[var(--color-positive)] text-[var(--color-positive)]'
          : 'border-[var(--color-critical)] text-[var(--color-critical)]'
      }`}
    >
      {status.provider}: {configured ? 'configured' : 'not configured'}
      {configured && status.mode !== null ? ` (${status.mode} mode)` : ''}
    </span>
  );
}
