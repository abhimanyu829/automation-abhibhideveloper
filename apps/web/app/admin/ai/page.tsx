import type { Metadata } from 'next';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { EmptyState } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { createServerAiClient } from '@/lib/server-ai';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { AiConsole, ProviderActions } from './ai-console';

export const metadata: Metadata = {
  title: 'AI administration',
};

export const dynamic = 'force-dynamic';

/**
 * The AI control plane for platform staff.
 *
 * It reads `/admin/ai/providers` and `/admin/ai/models`, both guarded by platform staff authority and a
 * stepped-up session. A customer who reaches this URL gets the API's refusal rendered as a failure view —
 * there is no client-side permission check that could be bypassed.
 *
 * The page states the gateway's configuration honestly. Saving a provider does not make requests work;
 * only a running gateway plus its two environment variables do, and `gatewayConfigured` is what the API
 * actually observed at startup.
 */
export default async function AdminAiPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const client = await createServerAiClient();
  const [providers, models] = await Promise.all([client.listProviders(), client.listModels()]);

  if (!providers.ok) {
    return <SessionFailureView failure={toUiFailure(providers.error)} />;
  }
  if (!models.ok) {
    return <SessionFailureView failure={toUiFailure(models.error)} />;
  }

  const { providers: providerList, gatewayConfigured } = providers.data;
  const { models: modelList } = models.data;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="AI"
        description="One internal gateway routes every model request. This screen configures which providers and models are approved, what each workspace may use, and what it may spend."
      />

      <Panel
        title={`${providerList.length} provider${providerList.length === 1 ? '' : 's'}`}
        description="A provider row stores a credential reference, never a key: the gateway resolves env:NAME from its own environment."
      >
        {providerList.length === 0 ? (
          <EmptyState
            title="No providers configured"
            description="Add a provider below, then a model, then enable the model and give it a price. Until then every completion is refused before any provider is contacted."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {providerList.map((provider) => (
              <li
                key={provider.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-col gap-0.5">
                  <span className="font-medium">{provider.displayName}</span>
                  <span className="font-mono text-xs text-[var(--color-ink-muted)]">
                    {provider.providerType} · gateway {provider.gatewayProvider} ·{' '}
                    {provider.credentialReference}
                  </span>
                </span>
                <span className="flex flex-wrap items-center gap-3 text-xs text-[var(--color-ink-muted)]">
                  <span>
                    {provider.status} · validation {provider.lastValidationStatus}
                    {provider.lastValidatedAt === null
                      ? ''
                      : ` at ${formatTimestamp(provider.lastValidatedAt)}`}{' '}
                    · {provider.modelCount} model{provider.modelCount === 1 ? '' : 's'}
                  </span>
                  <ProviderActions provider={provider} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title={`${modelList.length} model${modelList.length === 1 ? '' : 's'}`}
        description="A model is requestable only when it is enabled, in the workspace's policy, and priced."
      >
        {modelList.length === 0 ? (
          <EmptyState
            title="No models in the catalogue"
            description="Add a model alias and the upstream model it maps to. The alias is the name a workspace asks for; the upstream name is only ever sent to the gateway."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {modelList.map((model) => (
              <li
                key={model.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-col gap-0.5">
                  <span className="font-mono text-sm font-medium">{model.alias}</span>
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    {model.providerType} · upstream {model.upstreamModel} ·{' '}
                    {model.features.join(', ')}
                    {model.maxOutputTokens === null ? '' : ` · max ${model.maxOutputTokens} tokens`}
                  </span>
                </span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  {model.enabled ? 'enabled' : 'disabled'} ·{' '}
                  {model.currentPrice === null
                    ? 'no price (cost is recorded as unknown, never as zero)'
                    : `${model.currentPrice.inputPerMillionMinor} in / ${model.currentPrice.outputPerMillionMinor} out per million, ${model.currentPrice.currency} minor units, since ${formatTimestamp(model.currentPrice.effectiveFrom)}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="Configure"
        description="Every change here is audited with the actor and the target. Nothing is applied until the API accepts it."
      >
        <AiConsole
          providers={providerList}
          models={modelList}
          gatewayConfigured={gatewayConfigured}
        />
      </Panel>
    </div>
  );
}
