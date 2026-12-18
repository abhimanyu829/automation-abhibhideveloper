'use client';

import { useState, type FormEvent } from 'react';
import type {
  AiModelSummary,
  AiProviderSummary,
  UpsertAiWorkspacePolicyRequest,
} from '@saas/contracts';
import { FailureView } from '@/components/state-view';
import { Field, SubmitButton, SuccessNotice } from '@/components/form-parts';
import { getBrowserAiClient } from '@/lib/browser-ai';
import { hardReload, type Reloader } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { AiClient } from '@/lib/ai';

/**
 * The AI control-plane console.
 *
 * Everything here talks to `/admin/ai/*`, which the API guards with platform staff authority *and* a
 * stepped-up session. The component therefore contains no permission logic of its own: a customer who
 * reaches this page sees the API's refusal rendered, not a hidden button.
 *
 * Two facts are shown rather than hidden, because hiding them would be the lie this phase is most
 * exposed to:
 *
 *  * A provider row holds a credential **reference** (`env:OPENAI_API_KEY`), never a key. The gateway
 *    process resolves it from its own environment, so there is nothing here to reveal.
 *  * A model whose alias is not enabled cannot be requested even if a policy allows it, and the console
 *    says so next to the toggle instead of letting an operator discover it from a refusal later.
 */
export function AiConsole({
  providers,
  models,
  gatewayConfigured,
  client,
  reload = hardReload,
}: {
  readonly providers: readonly AiProviderSummary[];
  readonly models: readonly AiModelSummary[];
  readonly gatewayConfigured: boolean;
  readonly client?: AiClient;
  readonly reload?: Reloader;
}) {
  return (
    <div className="flex flex-col gap-6">
      {gatewayConfigured ? null : (
        <div
          className="rounded-lg border border-[var(--color-caution)] bg-[#fdf8ef] p-4 sm:p-5"
          role="status"
          aria-live="polite"
        >
          <h2 className="m-0 text-sm font-semibold tracking-tight text-[var(--color-caution)]">
            No gateway is configured on this deployment
          </h2>
          <p className="mt-2 mb-0 text-sm text-[var(--color-ink-muted)]">
            The catalogue below is real and editable, but a completion would be refused with
            <code className="mx-1 font-mono">AI_GATEWAY_UNAVAILABLE</code>
            because this API has no <code className="font-mono">AI_GATEWAY_BASE_URL</code> or
            <code className="mx-1 font-mono">AI_GATEWAY_MASTER_KEY</code>. Start the pinned gateway
            from
            <code className="mx-1 font-mono">infra/llm-gateway/compose.yaml</code> and set both
            variables before offering AI to any workspace.
          </p>
        </div>
      )}

      <ProviderForms client={client} reload={reload} providers={providers} />
      <ModelForms client={client} reload={reload} models={models} providers={providers} />
      <PolicyForm client={client} />
    </div>
  );
}

/** Per-provider actions: a real connection test, which never claims success it did not observe. */
export function ProviderActions({
  provider,
  client,
}: {
  readonly provider: AiProviderSummary;
  readonly client?: AiClient;
}) {
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  async function test(): Promise<void> {
    setPending(true);
    setOutcome(null);
    setFailure(null);
    // A provider with no `probe` route cannot be tested; the gateway's own refusal is the answer.
    const result = await (client ?? getBrowserAiClient()).testProvider(provider.id);
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setOutcome(
      result.data.ok
        ? `Gateway answered for this provider (${result.data.status}, ${result.data.detail})`
        : `Gateway could not use this provider (${result.data.status}, ${result.data.detail})`,
    );
  }

  return (
    <span className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => void test()}
        disabled={pending}
        aria-disabled={pending}
        className="rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-3 py-1 text-xs font-medium disabled:opacity-60"
      >
        {pending ? 'Testing…' : 'Test connection'}
      </button>
      {outcome === null ? null : (
        <span className="text-xs text-[var(--color-ink-muted)]" role="status" aria-live="polite">
          {outcome}
        </span>
      )}
      {failure === null ? null : <FailureView failure={failure} />}
    </span>
  );
}

function ProviderForms({
  providers,
  client,
  reload,
}: {
  readonly providers: readonly AiProviderSummary[];
  readonly client?: AiClient;
  readonly reload: Reloader;
}) {
  const [providerType, setProviderType] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [gatewayProvider, setGatewayProvider] = useState('');
  const [credentialReference, setCredentialReference] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserAiClient()).createProvider({
      providerType: providerType.trim().toLowerCase(),
      displayName: displayName.trim(),
      gatewayProvider: gatewayProvider.trim().toLowerCase(),
      credentialReference: credentialReference.trim(),
    });
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    reload();
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)} noValidate>
      <Field
        id="ai-provider-type"
        name="providerType"
        label="Provider type"
        value={providerType}
        onChange={setProviderType}
        hint="Lowercase identifier such as openai or anthropic. Unique across the deployment."
        required
        error={fieldErrorOf(failure, 'providerType')}
      />
      <Field
        id="ai-provider-name"
        name="displayName"
        label="Display name"
        value={displayName}
        onChange={setDisplayName}
        required
        error={fieldErrorOf(failure, 'displayName')}
      />
      <Field
        id="ai-provider-gateway"
        name="gatewayProvider"
        label="Gateway provider prefix"
        value={gatewayProvider}
        onChange={setGatewayProvider}
        hint="The prefix the gateway expects in its model string, for example openai or anthropic."
        required
        error={fieldErrorOf(failure, 'gatewayProvider')}
      />
      <Field
        id="ai-provider-credential"
        name="credentialReference"
        label="Credential reference"
        value={credentialReference}
        onChange={setCredentialReference}
        hint="A reference only: env:OPENAI_API_KEY. The gateway resolves the value from its own environment, so no key is ever stored here."
        mono
        required
        error={fieldErrorOf(failure, 'credentialReference')}
      />
      {failure === null ? null : <FailureView failure={failure} />}
      <SubmitButton pending={pending}>Add provider</SubmitButton>
      {providers.length === 0 ? null : (
        <p className="m-0 text-xs text-[var(--color-ink-muted)]">
          {providers.length} provider{providers.length === 1 ? '' : 's'} configured.
        </p>
      )}
    </form>
  );
}

function ModelForms({
  models,
  providers,
  client,
  reload,
}: {
  readonly models: readonly AiModelSummary[];
  readonly providers: readonly AiProviderSummary[];
  readonly client?: AiClient;
  readonly reload: Reloader;
}) {
  const [providerType, setProviderType] = useState('');
  const [alias, setAlias] = useState('');
  const [upstreamModel, setUpstreamModel] = useState('');
  const [maxOutputTokens, setMaxOutputTokens] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    setFailure(null);
    const selected = providers.find(
      (provider) => provider.providerType === providerType.trim().toLowerCase(),
    );
    if (selected === undefined) {
      setPending(false);
      setFailure({
        kind: 'validation_failed',
        message: 'That provider type is not configured.',
        requestId: null,
        fieldErrors: {},
      });
      return;
    }
    const result = await (client ?? getBrowserAiClient()).createModel({
      providerConfigId: selected.id,
      alias: alias.trim().toLowerCase(),
      upstreamModel: upstreamModel.trim(),
      // A new alias starts disabled on purpose: enabling it is a deliberate second step, so a typo
      // cannot become a requestable model the moment it is created.
      enabled: false,
      features: ['chat'],
      maxOutputTokens: maxOutputTokens.trim() === '' ? null : Number(maxOutputTokens),
    });
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    reload();
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)} noValidate>
      <Field
        id="ai-model-provider"
        name="providerType"
        label="Provider type"
        value={providerType}
        onChange={setProviderType}
        hint={
          providers.length === 0
            ? 'No provider exists yet, so there is nothing to attach a model to. Add one above.'
            : `One of: ${providers.map((provider) => provider.providerType).join(', ')}.`
        }
        required
        error={fieldErrorOf(failure, 'providerType')}
      />
      <Field
        id="ai-model-alias"
        name="alias"
        label="Model alias"
        value={alias}
        onChange={setAlias}
        hint="The name workspaces ask for. Lowercase, digits and hyphens. Unique across the deployment."
        required
        error={fieldErrorOf(failure, 'alias')}
      />
      <Field
        id="ai-model-upstream"
        name="upstreamModel"
        label="Upstream model"
        value={upstreamModel}
        onChange={setUpstreamModel}
        hint="What the provider is actually called, for example gpt-4o-mini. Sent only to the gateway."
        required
        error={fieldErrorOf(failure, 'upstreamModel')}
      />
      <Field
        id="ai-model-max-output"
        name="maxOutputTokens"
        label="Max output tokens"
        value={maxOutputTokens}
        onChange={setMaxOutputTokens}
        inputMode="numeric"
        hint="Optional catalogue ceiling. The effective cap is the smallest of this, the workspace policy, and the deployment setting."
        error={fieldErrorOf(failure, 'maxOutputTokens')}
      />
      {failure === null ? null : <FailureView failure={failure} />}
      <SubmitButton pending={pending}>Add model</SubmitButton>
      {models.length === 0 ? null : (
        <p className="m-0 text-xs text-[var(--color-ink-muted)]">
          A new model starts disabled. Enable it, then give it a price, before a workspace can spend
          on it.
        </p>
      )}
    </form>
  );
}

/** Upserts one workspace policy. Tenant and workspace ids are copied from the organization pages. */
function PolicyForm({ client }: { readonly client?: AiClient }) {
  const [tenantId, setTenantId] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [aliases, setAliases] = useState('');
  const [requestsPerMinute, setRequestsPerMinute] = useState('60');
  const [maxOutputTokens, setMaxOutputTokens] = useState('1024');
  const [budgetPeriod, setBudgetPeriod] = useState<'daily' | 'monthly'>('monthly');
  const [budgetLimitMinor, setBudgetLimitMinor] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    setFailure(null);
    setSaved(false);
    const aliasList = aliases
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry !== '');
    const payload: UpsertAiWorkspacePolicyRequest = {
      tenantId: tenantId.trim(),
      workspaceId: workspaceId.trim(),
      enabled,
      allowedModelAliases: aliasList,
      defaultModelAlias: aliasList[0] ?? null,
      requestsPerMinute: Number(requestsPerMinute),
      maxOutputTokens: Number(maxOutputTokens),
      budgetPeriod,
      budgetLimitMinor: budgetLimitMinor.trim() === '' ? null : Number(budgetLimitMinor),
      budgetCurrency: 'USD',
    };
    const result = await (client ?? getBrowserAiClient()).setPolicy(payload);
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setSaved(true);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)} noValidate>
      <Field
        id="ai-policy-tenant"
        name="tenantId"
        label="Organization id"
        value={tenantId}
        onChange={setTenantId}
        mono
        required
        error={fieldErrorOf(failure, 'tenantId')}
      />
      <Field
        id="ai-policy-workspace"
        name="workspaceId"
        label="Workspace id"
        value={workspaceId}
        onChange={setWorkspaceId}
        mono
        required
        error={fieldErrorOf(failure, 'workspaceId')}
      />
      <Field
        id="ai-policy-aliases"
        name="aliases"
        label="Allowed model aliases"
        value={aliases}
        onChange={setAliases}
        hint="Comma separated. Each alias must already exist in the catalogue. The first one becomes the default."
        required
        error={fieldErrorOf(failure, 'allowedModelAliases')}
      />
      <Field
        id="ai-policy-rpm"
        name="requestsPerMinute"
        label="Requests per minute"
        value={requestsPerMinute}
        onChange={setRequestsPerMinute}
        inputMode="numeric"
        required
        error={fieldErrorOf(failure, 'requestsPerMinute')}
      />
      <Field
        id="ai-policy-max-output"
        name="maxOutputTokens"
        label="Max output tokens"
        value={maxOutputTokens}
        onChange={setMaxOutputTokens}
        inputMode="numeric"
        required
        error={fieldErrorOf(failure, 'maxOutputTokens')}
      />
      <Field
        id="ai-policy-budget-period"
        name="budgetPeriod"
        label="Budget period"
        value={budgetPeriod}
        onChange={(value) => setBudgetPeriod(value === 'daily' ? 'daily' : 'monthly')}
        hint="daily or monthly. The period rolls over in UTC."
        required
        error={fieldErrorOf(failure, 'budgetPeriod')}
      />
      <Field
        id="ai-policy-budget-limit"
        name="budgetLimitMinor"
        label="Budget limit (minor units)"
        value={budgetLimitMinor}
        onChange={setBudgetLimitMinor}
        inputMode="numeric"
        hint="Leave empty for no hard cap. A capped workspace reserves before every request, which is what makes concurrent overspend impossible."
        error={fieldErrorOf(failure, 'budgetLimitMinor')}
      />
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => {
            setEnabled(event.currentTarget.checked);
          }}
        />
        Policy enabled
      </label>
      {failure === null ? null : <FailureView failure={failure} />}
      {saved ? <SuccessNotice>Policy saved.</SuccessNotice> : null}
      <SubmitButton pending={pending}>Save policy</SubmitButton>
    </form>
  );
}
