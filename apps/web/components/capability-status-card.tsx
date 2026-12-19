import type { ActivepiecesCapabilityState } from '@saas/contracts';
import type { CapabilityStatusResult } from '@/lib/activepieces-status';
import { Panel } from './panel';

export const WORKFLOWS_NOT_AVAILABLE_TEXT = 'Workflows are not available in this deployment.';
export const WORKFLOW_STATUS_UNAVAILABLE_TEXT = 'Workflow status is unavailable right now.';

export interface CapabilityStatusCardProps {
  /** Capability registry, or the unavailable marker when it could not be read. */
  readonly status: CapabilityStatusResult;
}

const STATE_LABELS: Readonly<Record<ActivepiecesCapabilityState, string>> = {
  AVAILABLE: 'Enabled',
  LICENSE_GATED: 'Licence required',
  INFRA_BLOCKED: 'Blocked by infrastructure',
  NOT_CONFIGURED: 'Not configured',
  NOT_IMPLEMENTED: 'Not implemented',
};

/**
 * Badge for a capability state. `StatusBadge` only speaks the platform vocabulary
 * (operational/degraded/unreachable), which would mislabel capability states, so this uses the same
 * pill styling with the capability's own words.
 */
function CapabilityBadge({ state }: { readonly state: ActivepiecesCapabilityState }) {
  const tone = state === 'AVAILABLE' ? 'bg-[var(--color-positive)]' : 'bg-[var(--color-caution)]';
  return (
    <span
      className={`inline-flex items-center rounded-full border-transparent px-3 py-1 text-xs font-semibold tracking-wide text-white ${tone}`}
    >
      {STATE_LABELS[state]}
    </span>
  );
}

/** Capability states only. Never shows workflow or run counts, activation controls or editor links. */
export function CapabilityStatusCard({ status }: CapabilityStatusCardProps) {
  if (status.kind === 'unavailable') {
    return (
      <Panel title="Workflows">
        <p className="m-0 text-sm">{WORKFLOW_STATUS_UNAVAILABLE_TEXT}</p>
      </Panel>
    );
  }
  const { capabilities, licenceConfirmed, phase3IngressReady } = status.data;
  const anyNotEnabled = capabilities.some((entry) => entry.state !== 'AVAILABLE');
  return (
    <Panel title="Workflows">
      <ul className="m-0 list-none space-y-2 p-0">
        {capabilities.map((entry) => (
          <li key={entry.id} className="flex items-center justify-between gap-3 text-sm">
            <span>{entry.id}</span>
            <CapabilityBadge state={entry.state} />
          </li>
        ))}
      </ul>
      <dl className="mt-4 mb-0 space-y-1 text-sm">
        <div className="flex gap-2">
          <dt>Licence confirmed:</dt>
          <dd className="m-0">{licenceConfirmed ? 'Yes' : 'No'}</dd>
        </div>
        <div className="flex gap-2">
          <dt>Ingress ready:</dt>
          <dd className="m-0">{phase3IngressReady ? 'Yes' : 'No'}</dd>
        </div>
      </dl>
      {anyNotEnabled ? <p className="mt-4 mb-0 text-sm">{WORKFLOWS_NOT_AVAILABLE_TEXT}</p> : null}
    </Panel>
  );
}
