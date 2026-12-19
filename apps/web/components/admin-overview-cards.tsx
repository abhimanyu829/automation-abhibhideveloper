import type { ReactNode } from 'react';
import Link from 'next/link';
import type {
  AiProviderListResponse,
  PlanListResponse,
  ProviderStatusDto,
  ReadinessResponse,
  TemplateDeploymentPreflightResponse,
  TemplateStatus,
} from '@saas/contracts';
import { ProviderStatusBadge } from '@/app/admin/billing/provider-status-badge';
import { Panel } from '@/components/panel';
import { StateBox } from '@/components/state-view';
import { StatusBadge } from '@/components/status-badge';
import { deploymentLabel } from '@/components/deployment-panel';
import { mapReadinessToPlatformStatus } from '@/lib/platform-status';
import type { Settled } from '@/lib/settle';

const TEMPLATE_STATUS_ORDER: readonly TemplateStatus[] = [
  'draft',
  'in_review',
  'published',
  'archived',
];

export type TemplateCounts = Readonly<Record<TemplateStatus, Settled<number>>>;

/**
 * Renders one card from a settled source. `hidden` omits the card; `unavailable` shows a notice for
 * this card only. Nothing numeric is rendered unless the source returned data.
 */
function CardFrame<T>({
  title,
  description,
  settled,
  href,
  linkLabel,
  children,
}: {
  readonly title: string;
  readonly description?: string;
  readonly settled: Settled<T>;
  readonly href: string;
  readonly linkLabel: string;
  readonly children: (data: T) => ReactNode;
}) {
  if (settled.kind === 'hidden') {
    return null;
  }
  if (settled.kind === 'unavailable') {
    return (
      <StateBox tone="warning" title={`${title}: unavailable`} live="status">
        <p className="m-0">This information could not be loaded right now. Reload to try again.</p>
        <p className="m-0">
          <Link className="text-[var(--color-accent)] underline" href={href}>
            {linkLabel}
          </Link>
        </p>
      </StateBox>
    );
  }
  return (
    <Panel title={title} {...(description === undefined ? {} : { description })}>
      <div className="flex flex-col gap-3">
        {children(settled.data)}
        <p className="m-0 text-sm">
          <Link className="text-[var(--color-accent)] underline" href={href}>
            {linkLabel}
          </Link>
        </p>
      </div>
    </Panel>
  );
}

export function ReadinessCard({ settled }: { readonly settled: Settled<ReadinessResponse> }) {
  return (
    <CardFrame
      title="Platform readiness"
      settled={settled}
      href="/admin/ai"
      linkLabel="AI administration"
    >
      {(readiness) => {
        const status = mapReadinessToPlatformStatus(readiness);
        return (
          <div className="flex flex-wrap items-center gap-3">
            <StatusBadge state={status.state} />
            <span className="text-sm text-[var(--color-ink-muted)]">
              {status.healthyDependencies} of {status.totalDependencies} required services healthy
            </span>
          </div>
        );
      }}
    </CardFrame>
  );
}

/** Template counts come from each status query's own `total`, so one failed status never shows as zero. */
export function TemplateCountsCard({ counts }: { readonly counts: TemplateCounts }) {
  const entries = TEMPLATE_STATUS_ORDER.map((status) => [status, counts[status]] as const);
  if (entries.every(([, settled]) => settled.kind === 'hidden')) {
    return null;
  }
  return (
    <Panel title="Templates by status" description="Counts reported by the template catalogue.">
      <div className="flex flex-col gap-3">
        <dl className="m-0 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
          {entries.map(([status, settled]) => (
            <div key={status}>
              <dt className="text-xs text-[var(--color-ink-muted)]">
                {status.replaceAll('_', ' ')}
              </dt>
              <dd className="m-0 font-mono">
                {settled.kind === 'data' ? settled.data : 'unavailable'}
              </dd>
            </div>
          ))}
        </dl>
        <p className="m-0 text-sm">
          <Link className="text-[var(--color-accent)] underline" href="/admin/templates">
            Manage templates
          </Link>
        </p>
      </div>
    </Panel>
  );
}

export function PlansCard({
  plans,
  provider,
}: {
  readonly plans: Settled<PlanListResponse>;
  readonly provider: Settled<ProviderStatusDto>;
}) {
  return (
    <CardFrame
      title="Billing plans"
      settled={plans}
      href="/admin/billing/plans"
      linkLabel="Manage plans"
    >
      {(data) => (
        <div className="flex flex-col gap-2 text-sm">
          <span>
            {data.plans.length} plan{data.plans.length === 1 ? '' : 's'}
          </span>
          {provider.kind === 'hidden' ? null : (
            <span>
              <ProviderStatusBadge status={provider.kind === 'data' ? provider.data : null} />
            </span>
          )}
          <Link className="text-[var(--color-accent)] underline" href="/admin/billing/webhooks">
            Webhook events
          </Link>
        </div>
      )}
    </CardFrame>
  );
}

export function AiGatewayCard({ settled }: { readonly settled: Settled<AiProviderListResponse> }) {
  return (
    <CardFrame title="AI gateway" settled={settled} href="/admin/ai" linkLabel="AI administration">
      {(data) => (
        <div className="flex flex-col gap-1 text-sm">
          <span>Gateway {data.gatewayConfigured ? 'configured' : 'not configured'}</span>
          <span className="text-[var(--color-ink-muted)]">
            {data.providers.length} provider{data.providers.length === 1 ? '' : 's'} saved
          </span>
        </div>
      )}
    </CardFrame>
  );
}

export function DeploymentBlockersCard({
  settled,
}: {
  readonly settled: Settled<TemplateDeploymentPreflightResponse>;
}) {
  return (
    <CardFrame
      title="Deployment blockers"
      settled={settled}
      href="/admin/templates"
      linkLabel="Manage templates"
    >
      {(deployment) =>
        deployment.ready ? (
          <p className="m-0 text-sm">No blockers. Every capability reports available.</p>
        ) : (
          <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-sm">
            {deployment.blockedCapabilities.map((code) => (
              <li key={code}>{deploymentLabel(code)}</li>
            ))}
          </ul>
        )
      }
    </CardFrame>
  );
}
