import type { PlatformStatus } from '@saas/contracts';
import { PLATFORM_STATE_LABELS } from '@/lib/platform-status';

const STATE_STYLES: Readonly<Record<PlatformStatus['state'], string>> = {
  operational: 'border-transparent bg-[var(--color-positive)] text-white',
  degraded: 'border-transparent bg-[var(--color-caution)] text-white',
  unreachable: 'border-transparent bg-[var(--color-critical)] text-white',
};

export interface StatusBadgeProps {
  readonly state: PlatformStatus['state'];
}

/**
 * Status pill. The label is text, not colour alone, so the state is available to
 * colour-blind users and screen readers.
 */
export function StatusBadge({ state }: StatusBadgeProps) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold tracking-wide ${STATE_STYLES[state]}`}
    >
      {PLATFORM_STATE_LABELS[state]}
    </span>
  );
}
