'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, SubmitButton } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { validateName } from '@/lib/validation';

export interface CreateTenantFormProps {
  readonly client?: SessionClient;
  readonly navigate?: Navigator;
}

/**
 * Creates an organization.
 *
 * Only a name is collected. The API derives the slug inside the same transaction that creates
 * the owner membership and a default workspace, so there is nothing else to send — and asking
 * for a slug here would imply a second, failing round trip.
 */
export function CreateTenantForm({ client, navigate = hardNavigate }: CreateTenantFormProps) {
  const [name, setName] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const nameError = submitted ? validateName(name) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    if (validateName(name) !== null) {
      setFailure(null);
      return;
    }
    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserSessionClient()).createTenant({
      name: name.trim(),
    });
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    navigate(`/tenants/${result.data.id}`);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <Field
        id="create-tenant-name"
        name="name"
        label="Organization name"
        value={name}
        onChange={setName}
        hint="The URL handle is derived from this name and can be changed afterwards."
        required
        error={nameError ?? fieldErrorOf(failure, 'name')}
      />
      <div>
        <SubmitButton pending={pending} pendingLabel="Creating…">
          Create organization
        </SubmitButton>
      </div>
      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
