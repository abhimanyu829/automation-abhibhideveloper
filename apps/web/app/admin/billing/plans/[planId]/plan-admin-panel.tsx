'use client';

import { useState, type FormEvent } from 'react';
import type { PlanDto, PlanVersionDto, PublishedPlanListResponse } from '@saas/contracts';
import { FailureView } from '@/components/state-view';
import { Field, SubmitButton, SuccessNotice } from '@/components/form-parts';
import { formatMinorAmount, type BillingClient } from '@/lib/billing';
import { getBrowserBillingClient } from '@/lib/browser-billing';
import { hardReload, type Reloader } from '@/lib/navigation';
import { toUiFailure, type UiFailure } from '@/lib/session-errors';
import {
  PlanFields,
  buildPlanInput,
  planFormStateFromVersion,
  type PlanFormState,
} from '../../plan-fields';

export interface PlanAbilities {
  readonly managePlans: boolean;
  readonly publishPlans: boolean;
}

/**
 * Everything staff do to one plan. The draft version is the only editable one. Actions the staff
 * role lacks are not rendered (the API still refuses them), as are actions the state does not allow.
 */
export function PlanAdminPanel({
  plan,
  can,
  client,
  reload = hardReload,
}: {
  readonly plan: PlanDto;
  readonly can: PlanAbilities;
  readonly client?: BillingClient;
  readonly reload?: Reloader;
}) {
  const api = client ?? getBrowserBillingClient();
  const draft: PlanVersionDto | null = plan.versions.find((v) => v.status === 'draft') ?? null;
  const archived = plan.status === 'archived';

  const [name, setName] = useState(draft?.name ?? '');
  const [description, setDescription] = useState(draft?.description ?? '');
  const [fields, setFields] = useState<PlanFormState | null>(
    draft === null ? null : planFormStateFromVersion(draft),
  );
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PublishedPlanListResponse | null>(null);

  async function run(
    action: () => Promise<
      | { readonly ok: true }
      | { readonly ok: false; readonly error: Parameters<typeof toUiFailure>[0] }
    >,
    success: string,
  ): Promise<void> {
    setPending(true);
    setFailure(null);
    setNotice(null);
    const result = await action();
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setNotice(success);
    reload();
  }

  async function save(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (draft === null || fields === null) {
      return;
    }
    setFormError(null);
    if (name.trim() === '') {
      setFormError('A name is required.');
      return;
    }
    const built = buildPlanInput(fields);
    if (!built.ok) {
      setFormError(built.message);
      return;
    }
    await run(
      () =>
        api.adminUpdateVersion(plan.id, draft.id, {
          name: name.trim(),
          description: description.trim() === '' ? null : description.trim(),
          prices: built.prices,
          entitlements: built.entitlements,
        }),
      'Draft saved.',
    );
  }

  async function loadPreview(): Promise<void> {
    if (draft === null) {
      return;
    }
    setPending(true);
    setFailure(null);
    const result = await api.adminPreviewVersion(plan.id, draft.id);
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setPreview(result.data);
  }

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3 rounded-lg border border-[var(--color-border-subtle)] p-4">
        <h2 className="m-0 text-sm font-semibold">Draft version</h2>
        {draft === null || fields === null ? (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            This plan has no draft version. Published versions cannot be edited.
          </p>
        ) : can.managePlans && !archived ? (
          <form className="flex flex-col gap-4" onSubmit={(event) => void save(event)} noValidate>
            <Field
              id="edit-name"
              name="name"
              label="Name"
              value={name}
              onChange={setName}
              required
            />
            <Field
              id="edit-description"
              name="description"
              label="Description"
              value={description}
              onChange={setDescription}
            />
            <PlanFields idPrefix="edit" state={fields} onChange={setFields} />
            {formError === null ? null : (
              <p role="alert" className="m-0 text-xs font-medium text-[var(--color-critical)]">
                {formError}
              </p>
            )}
            <div>
              <SubmitButton pending={pending} pendingLabel="Saving…">
                Save draft
              </SubmitButton>
            </div>
          </form>
        ) : (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            Draft v{String(draft.version)} &ldquo;{draft.name}&rdquo;. Your role cannot edit it.
          </p>
        )}
      </section>

      <section className="flex flex-col gap-3 rounded-lg border border-[var(--color-border-subtle)] p-4">
        <h2 className="m-0 text-sm font-semibold">Lifecycle</h2>
        <div className="flex flex-wrap gap-2">
          {draft !== null ? (
            <button
              className="rounded-md border border-[var(--color-border-subtle)] px-3 py-1.5 text-sm"
              type="button"
              disabled={pending}
              onClick={() => void loadPreview()}
            >
              Preview customer view
            </button>
          ) : null}
          {draft !== null && can.publishPlans && !archived ? (
            <button
              className="rounded-md bg-[var(--color-accent)] px-3 py-1.5 text-sm text-white"
              type="button"
              disabled={pending}
              onClick={() =>
                void run(() => api.adminPublishVersion(plan.id, draft.id), 'Published.')
              }
            >
              Publish v{String(draft.version)}
            </button>
          ) : null}
          {can.publishPlans && !archived ? (
            <button
              className="rounded-md border border-[var(--color-critical)] px-3 py-1.5 text-sm text-[var(--color-critical)]"
              type="button"
              disabled={pending}
              onClick={() => void run(() => api.adminArchivePlan(plan.id), 'Archived.')}
            >
              Archive plan
            </button>
          ) : null}
        </div>
        {draft !== null && can.publishPlans && !archived ? (
          <p className="m-0 text-xs text-[var(--color-ink-muted)]">
            Publishing makes this version immutable and supersedes the currently published version
            for new purchases. Existing subscriptions keep the version they bought.
          </p>
        ) : null}
        {notice === null ? null : <SuccessNotice>{notice}</SuccessNotice>}
        {failure === null ? null : <FailureView failure={failure} />}
      </section>

      {preview === null ? null : (
        <section className="flex flex-col gap-2 rounded-lg border border-[var(--color-border-subtle)] p-4">
          <h2 className="m-0 text-sm font-semibold">Customer preview</h2>
          {preview.plans.map((p) => (
            <div key={p.id} className="flex flex-col gap-1 text-sm">
              <span className="font-medium">{p.version.name}</span>
              {p.version.description === null ? null : <span>{p.version.description}</span>}
              <ul className="m-0 list-disc pl-5 text-xs">
                {p.version.prices.map((price) => (
                  <li key={price.id}>
                    {formatMinorAmount(price.amountMinor, price.currency)} / {price.interval}
                  </li>
                ))}
              </ul>
              <span className="font-mono text-xs text-[var(--color-ink-muted)]">
                {JSON.stringify(p.version.entitlements)}
              </span>
            </div>
          ))}
          {preview.notProvided.length === 0 ? null : (
            <p className="m-0 text-xs text-[var(--color-ink-muted)]">
              Not provided by this plan: {preview.notProvided.join(', ')}
            </p>
          )}
        </section>
      )}
    </div>
  );
}
