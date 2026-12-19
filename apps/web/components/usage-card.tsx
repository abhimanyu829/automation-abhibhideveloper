import type { LimitState, UsageItem, UsageResourceType, UsageSummary } from '@saas/contracts';
import { Panel } from '@/components/panel';
import type { Settled } from '@/lib/settle';

const LABELS: Readonly<Record<UsageResourceType, string>> = {
  ai_input_tokens: 'AI input tokens',
  ai_output_tokens: 'AI output tokens',
  ai_tokens_total: 'AI tokens (total)',
  workspaces: 'Workspaces',
  workflow_execution: 'Workflow executions',
  worker_runtime_ms: 'Worker runtime',
  storage_bytes: 'Storage',
  active_concurrency: 'Active concurrency',
};

const UNIT_LABELS: Readonly<Record<UsageItem['unit'], string>> = {
  tokens: 'tokens',
  count: '',
  milliseconds: 'ms',
  bytes: 'bytes',
};

const LIMIT_BADGES: Readonly<Record<LimitState, { text: string; className: string } | null>> = {
  not_configured: { text: 'No plan limit', className: 'border-[var(--color-border)]' },
  within_limit: null,
  near_limit: {
    text: 'Near limit',
    className: 'border-transparent bg-[var(--color-caution)] text-white',
  },
  limit_reached: {
    text: 'Limit reached',
    className: 'border-transparent bg-[var(--color-critical)] text-white',
  },
  not_supported: null,
};

/** Groups a non-negative decimal string with commas using string operations only (no float math). */
export function formatDecimalString(value: string): string {
  if (!/^[0-9]+$/.test(value)) {
    return value;
  }
  return BigInt(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function dateOnly(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toISOString().slice(0, 10);
}

function Value({ item }: { readonly item: UsageItem }) {
  if (item.status !== 'measured' || item.quantity === null) {
    return (
      <span className="text-[var(--color-ink-muted)]">
        {item.reason === 'BLOCKED_SOURCE_NOT_AVAILABLE' ? 'Not metered' : 'Unavailable'}
      </span>
    );
  }
  const unit = UNIT_LABELS[item.unit];
  return (
    <span className="font-medium">
      {formatDecimalString(item.quantity)}
      {unit === '' ? '' : ` ${unit}`}
    </span>
  );
}

function ItemRow({ item }: { readonly item: UsageItem }) {
  const badge = item.status === 'measured' ? LIMIT_BADGES[item.limitState] : null;
  const showLimit = item.status === 'measured' && item.limit !== null;
  return (
    <li className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <span className="text-[var(--color-ink-muted)]">{LABELS[item.resourceType]}</span>
      <Value item={item} />
      {showLimit && item.limit !== null ? (
        <span className="text-[var(--color-ink-muted)]">of {formatDecimalString(item.limit)}</span>
      ) : null}
      {badge === null ? null : (
        <span
          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-semibold ${badge.className}`}
        >
          {badge.text}
        </span>
      )}
    </li>
  );
}

export interface UsageCardProps {
  readonly usage: Settled<UsageSummary>;
}

/** Usage for the current period. A failed read never renders a quantity, so it can never show zero. */
export function UsageCard({ usage }: UsageCardProps) {
  if (usage.kind === 'hidden') {
    return null;
  }
  if (usage.kind === 'unavailable') {
    return (
      <Panel title="Usage">
        <p className="m-0 text-sm" role="status">
          Usage is unavailable right now.
        </p>
      </Panel>
    );
  }
  const { period, items } = usage.data;
  return (
    <Panel title="Usage">
      <p className="m-0 mb-3 text-sm text-[var(--color-ink-muted)]">
        Period {dateOnly(period.start)} to {dateOnly(period.end)}
      </p>
      <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
        {items.map((item) => (
          <ItemRow key={item.resourceType} item={item} />
        ))}
      </ul>
    </Panel>
  );
}
