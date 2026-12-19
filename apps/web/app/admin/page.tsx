import type { Metadata } from 'next';
import { TEMPLATE_STATUSES, type TemplateStatus } from '@saas/contracts';
import {
  AiGatewayCard,
  DeploymentBlockersCard,
  PlansCard,
  ReadinessCard,
  TemplateCountsCard,
  type TemplateCounts,
} from '@/components/admin-overview-cards';
import { PageHeader } from '@/components/page-header';
import { SessionFailureView } from '@/components/session-failure-view';
import { createApiClient } from '@/lib/api-client';
import { readWebConfig } from '@/lib/env';
import { createServerAiClient } from '@/lib/server-ai';
import { createServerBillingClient } from '@/lib/server-billing';
import { requireSession } from '@/lib/server-session';
import { createServerTemplateClient } from '@/lib/server-templates';
import { settle, type Settled } from '@/lib/settle';

export const metadata: Metadata = {
  title: 'Staff overview',
};

export const dynamic = 'force-dynamic';

/**
 * The staff overview. Every card is an independent source: a 403 omits that card, any other failure
 * shows an unavailable notice for that card only, and no count is ever invented.
 */
export default async function AdminOverviewPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const config = readWebConfig();
  const [templates, billing, ai] = await Promise.all([
    createServerTemplateClient(),
    createServerBillingClient(),
    createServerAiClient(),
  ]);
  const api = createApiClient({ baseUrl: config.apiBaseUrl, timeoutMs: config.apiTimeoutMs });

  const [readiness, plans, provider, providers, preflight, ...countResults] = await Promise.all([
    api.getReadiness(),
    billing.adminListPlans(),
    billing.adminProviderStatus(),
    ai.listProviders(),
    templates.globalDeploymentPreflight(),
    ...TEMPLATE_STATUSES.map((status) =>
      templates.listAdminTemplates({ status, page: 1, pageSize: 1 }),
    ),
  ]);

  const counts = Object.fromEntries(
    TEMPLATE_STATUSES.map((status, index): [TemplateStatus, Settled<number>] => {
      const settled = settle(countResults[index] as (typeof countResults)[number]);
      return [
        status,
        settled.kind === 'data' ? { kind: 'data', data: settled.data.total } : settled,
      ];
    }),
  ) as TemplateCounts;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Staff overview"
        description="A live summary of platform state. Each card shows only what your role may see."
      />
      <ReadinessCard settled={settle(readiness)} />
      <TemplateCountsCard counts={counts} />
      <PlansCard plans={settle(plans)} provider={settle(provider)} />
      <AiGatewayCard settled={settle(providers)} />
      <DeploymentBlockersCard settled={settle(preflight)} />
    </div>
  );
}
