'use client';

import {
  BILLING_INTERVALS,
  SUPPORTED_CURRENCIES,
  entitlementValuesSchema,
  priceAmountMinorSchema,
  type EntitlementValues,
  type PlanVersionDto,
} from '@saas/contracts';
import { Field } from '@/components/form-parts';
import type { PlanPriceInput } from '@/lib/billing';

/** Editable form state for a plan draft's prices and entitlements. All values are strings. */
export interface PlanFormState {
  readonly prices: readonly PlanPriceInput[];
  readonly workspaceMax: string;
  readonly aiEnabled: '' | 'true' | 'false';
  readonly aiModels: string;
  readonly aiRpm: string;
  readonly aiPeriodTokens: string;
}

export function emptyPlanFormState(): PlanFormState {
  return {
    prices: [
      { interval: BILLING_INTERVALS[0], currency: SUPPORTED_CURRENCIES[0], amountMinor: '' },
    ],
    workspaceMax: '',
    aiEnabled: '',
    aiModels: '',
    aiRpm: '',
    aiPeriodTokens: '',
  };
}

export function planFormStateFromVersion(version: PlanVersionDto): PlanFormState {
  const e = version.entitlements;
  return {
    prices: version.prices.map((p) => ({
      interval: p.interval,
      currency: p.currency,
      amountMinor: p.amountMinor,
    })),
    workspaceMax: e['workspace.max_count'] === undefined ? '' : String(e['workspace.max_count']),
    aiEnabled: e['ai.enabled'] === undefined ? '' : e['ai.enabled'] ? 'true' : 'false',
    aiModels: (e['ai.allowed_models'] ?? []).join(', '),
    aiRpm: e['ai.rpm_limit'] === undefined ? '' : String(e['ai.rpm_limit']),
    aiPeriodTokens: e['ai.period_tokens'] === undefined ? '' : String(e['ai.period_tokens']),
  };
}

export type PlanFormResult =
  | {
      readonly ok: true;
      readonly prices: readonly PlanPriceInput[];
      readonly entitlements: EntitlementValues;
    }
  | { readonly ok: false; readonly message: string };

/** Client-side check for fast feedback only; the API re-validates every value. */
export function buildPlanInput(state: PlanFormState): PlanFormResult {
  if (state.prices.length === 0) {
    return { ok: false, message: 'Add at least one price.' };
  }
  for (const price of state.prices) {
    if (!priceAmountMinorSchema.safeParse(price.amountMinor.trim()).success) {
      return {
        ok: false,
        message:
          'Each price must be a whole number of minor units (for example 49900), above zero.',
      };
    }
  }
  const candidate: Record<string, unknown> = {};
  if (state.workspaceMax.trim() !== '') {
    candidate['workspace.max_count'] = Number(state.workspaceMax.trim());
  }
  if (state.aiEnabled !== '') {
    candidate['ai.enabled'] = state.aiEnabled === 'true';
  }
  const models = state.aiModels
    .split(',')
    .map((m) => m.trim().toLowerCase())
    .filter((m) => m !== '');
  if (models.length > 0) {
    candidate['ai.allowed_models'] = models;
  }
  if (state.aiRpm.trim() !== '') {
    candidate['ai.rpm_limit'] = Number(state.aiRpm.trim());
  }
  if (state.aiPeriodTokens.trim() !== '') {
    candidate['ai.period_tokens'] = Number(state.aiPeriodTokens.trim());
  }
  const parsed = entitlementValuesSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      message:
        'Check the entitlement values: counts and limits are whole numbers, and model aliases are lowercase letters, digits and hyphens.',
    };
  }
  return {
    ok: true,
    prices: state.prices.map((p) => ({ ...p, amountMinor: p.amountMinor.trim() })),
    entitlements: parsed.data,
  };
}

const SELECT_CLASS =
  'rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-3 py-2 text-sm';

/** Price rows and the five capability fields. Controlled; the parent owns the state. */
export function PlanFields({
  idPrefix,
  state,
  onChange,
  disabled = false,
}: {
  readonly idPrefix: string;
  readonly state: PlanFormState;
  readonly onChange: (next: PlanFormState) => void;
  readonly disabled?: boolean;
}) {
  function setPrice(index: number, patch: Partial<PlanPriceInput>): void {
    onChange({
      ...state,
      prices: state.prices.map((p, i) => (i === index ? { ...p, ...patch } : p)),
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <fieldset className="m-0 flex flex-col gap-3 border-0 p-0" disabled={disabled}>
        <legend className="p-0 text-sm font-semibold">Prices</legend>
        <p className="m-0 text-xs text-[var(--color-ink-muted)]">
          Amounts are whole minor units (for 499.00 enter 49900). Decimals are not accepted.
        </p>
        {state.prices.map((price, index) => (
          <div
            key={`${idPrefix}-price-${String(index)}`}
            className="flex flex-wrap items-end gap-3"
          >
            <label
              className="flex flex-col gap-1 text-sm"
              htmlFor={`${idPrefix}-interval-${String(index)}`}
            >
              <span className="font-medium">Interval</span>
              <select
                className={SELECT_CLASS}
                id={`${idPrefix}-interval-${String(index)}`}
                value={price.interval}
                onChange={(event) => setPrice(index, { interval: event.target.value })}
              >
                {BILLING_INTERVALS.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <label
              className="flex flex-col gap-1 text-sm"
              htmlFor={`${idPrefix}-currency-${String(index)}`}
            >
              <span className="font-medium">Currency</span>
              <select
                className={SELECT_CLASS}
                id={`${idPrefix}-currency-${String(index)}`}
                value={price.currency}
                onChange={(event) => setPrice(index, { currency: event.target.value })}
              >
                {SUPPORTED_CURRENCIES.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            <Field
              id={`${idPrefix}-amount-${String(index)}`}
              name={`amountMinor-${String(index)}`}
              label="Amount (minor units)"
              value={price.amountMinor}
              onChange={(value) => setPrice(index, { amountMinor: value })}
              inputMode="numeric"
              mono
            />
            {state.prices.length > 1 ? (
              <button
                className="rounded-md border border-[var(--color-border-subtle)] px-3 py-2 text-sm"
                type="button"
                onClick={() =>
                  onChange({ ...state, prices: state.prices.filter((_, i) => i !== index) })
                }
              >
                Remove
              </button>
            ) : null}
          </div>
        ))}
        <div>
          <button
            className="rounded-md border border-[var(--color-border-subtle)] px-3 py-1.5 text-sm"
            type="button"
            onClick={() =>
              onChange({
                ...state,
                prices: [
                  ...state.prices,
                  {
                    interval: BILLING_INTERVALS[0],
                    currency: SUPPORTED_CURRENCIES[0],
                    amountMinor: '',
                  },
                ],
              })
            }
          >
            Add price
          </button>
        </div>
      </fieldset>

      <fieldset className="m-0 flex flex-col gap-3 border-0 p-0" disabled={disabled}>
        <legend className="p-0 text-sm font-semibold">Entitlements</legend>
        <p className="m-0 text-xs text-[var(--color-ink-muted)]">
          Leave a field empty to leave that capability out of the plan.
        </p>
        <Field
          id={`${idPrefix}-workspaces`}
          name="workspace.max_count"
          label="Maximum workspaces (workspace.max_count)"
          value={state.workspaceMax}
          onChange={(value) => onChange({ ...state, workspaceMax: value })}
          inputMode="numeric"
        />
        <label className="flex flex-col gap-1 text-sm" htmlFor={`${idPrefix}-ai-enabled`}>
          <span className="font-medium">AI access (ai.enabled)</span>
          <select
            className={SELECT_CLASS}
            id={`${idPrefix}-ai-enabled`}
            value={state.aiEnabled}
            onChange={(event) =>
              onChange({ ...state, aiEnabled: event.target.value as PlanFormState['aiEnabled'] })
            }
          >
            <option value="">Not set</option>
            <option value="true">Enabled</option>
            <option value="false">Disabled</option>
          </select>
        </label>
        <Field
          id={`${idPrefix}-ai-models`}
          name="ai.allowed_models"
          label="Allowed AI model aliases (ai.allowed_models)"
          hint="Comma separated, lowercase."
          value={state.aiModels}
          onChange={(value) => onChange({ ...state, aiModels: value })}
          mono
        />
        <Field
          id={`${idPrefix}-ai-rpm`}
          name="ai.rpm_limit"
          label="AI requests per minute (ai.rpm_limit)"
          value={state.aiRpm}
          onChange={(value) => onChange({ ...state, aiRpm: value })}
          inputMode="numeric"
        />
        <Field
          id={`-ai-period-tokens`}
          name="ai.period_tokens"
          label="AI tokens per billing period (ai.period_tokens)"
          hint="Input plus output tokens, 1 to 1000000000000."
          value={state.aiPeriodTokens}
          onChange={(value) => onChange({ ...state, aiPeriodTokens: value })}
          inputMode="numeric"
        />
      </fieldset>
    </div>
  );
}
