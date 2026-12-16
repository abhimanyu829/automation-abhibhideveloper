'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, SubmitButton } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { validateName } from '@/lib/validation';

export interface CreateWorkspaceFormProps {
  readonly tenantId: string;
  readonly client?: SessionClient;
  readonly navigate?: Navigator;
}

/**
 * Creates a workspace.
 *
 * Only a name is sent: the tenant comes from the path, the handle is derived server-side, and
 * the workspace is born with an `unassigned` automation binding. Nothing here can place the
 * workspace in another tenant or claim it already has an environment.
 */
export function CreateWorkspaceForm({
  tenantId,
  client,
  navigate = hardNavigate,
}: CreateWorkspaceFormProps) {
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
    const result = await (client ?? getBrowserSessionClient()).createWorkspace(tenantId, {
      name: name.trim(),
    });
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    navigate(`/tenants/${tenantId}/workspaces/${result.data.workspace.id}`);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <Field
        id="create-workspace-name"
        name="name"
        label="Workspace name"
        value={name}
        onChange={setName}
        hint="The URL handle is derived from this name and can be changed afterwards."
        required
        error={nameError ?? fieldErrorOf(failure, 'name')}
      />
      <div>
        <SubmitButton pending={pending} pendingLabel="Creating…">
          Create workspace
        </SubmitButton>
      </div>
      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
