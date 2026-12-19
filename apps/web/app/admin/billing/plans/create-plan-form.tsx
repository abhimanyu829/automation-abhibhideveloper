'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, SubmitButton } from '@/components/form-parts';
import { getBrowserBillingClient } from '@/lib/browser-billing';
import type { BillingClient } from '@/lib/billing';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import { PlanFields, buildPlanInput, emptyPlanFormState, type PlanFormState } from '../plan-fields';

/** Creates a draft plan with its first version. Nothing is purchasable until a version is published. */
export function CreatePlanForm({
  client,
  navigate = hardNavigate,
}: {
  readonly client?: BillingClient;
  readonly navigate?: Navigator;
}) {
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [fields, setFields] = useState<PlanFormState>(emptyPlanFormState);
  const [pending, setPending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  const slugError =
    submitted && !/^[a-z][a-z0-9-]{2,63}$/u.test(slug)
      ? 'Use 3–64 lowercase letters, digits, or hyphens.'
      : null;
  const nameError = submitted && name.trim() === '' ? 'A name is required.' : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    setFailure(null);
    setFormError(null);
    const built = buildPlanInput(fields);
    if (!/^[a-z][a-z0-9-]{2,63}$/u.test(slug) || name.trim() === '') {
      return;
    }
    if (!built.ok) {
      setFormError(built.message);
      return;
    }
    setPending(true);
    const result = await (client ?? getBrowserBillingClient()).adminCreatePlan({
      slug: slug.trim(),
      name: name.trim(),
      description: description.trim() === '' ? null : description.trim(),
      prices: built.prices,
      entitlements: built.entitlements,
    });
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    navigate(`/admin/billing/plans/${result.data.id}`);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <Field
        id="plan-slug"
        name="slug"
        label="Slug"
        value={slug}
        onChange={setSlug}
        hint="Permanent identifier."
        required
        error={slugError ?? fieldErrorOf(failure, 'slug')}
      />
      <Field
        id="plan-name"
        name="name"
        label="Name"
        value={name}
        onChange={setName}
        required
        error={nameError ?? fieldErrorOf(failure, 'name')}
      />
      <Field
        id="plan-description"
        name="description"
        label="Description"
        value={description}
        onChange={setDescription}
      />
      <PlanFields idPrefix="create" state={fields} onChange={setFields} />
      {formError === null ? null : (
        <p role="alert" className="m-0 text-xs font-medium text-[var(--color-critical)]">
          {formError}
        </p>
      )}
      <div>
        <SubmitButton pending={pending} pendingLabel="Creating…">
          Create draft
        </SubmitButton>
      </div>
      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
