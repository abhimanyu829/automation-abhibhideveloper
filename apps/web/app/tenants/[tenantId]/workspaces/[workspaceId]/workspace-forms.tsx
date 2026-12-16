'use client';

import { useState, type FormEvent } from 'react';
import type { WorkspaceStatus } from '@saas/contracts';
import { FailureView } from '@/components/state-view';
import { Field, FieldGroup, SubmitButton } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardReload, type Reloader } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { validateName, validateSlug } from '@/lib/validation';

export interface WorkspaceSettingsFormProps {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly initialName: string;
  readonly initialSlug: string;
  readonly client?: SessionClient;
  readonly reload?: Reloader;
}

/** Renames a workspace or changes its tenant-scoped handle. */
export function WorkspaceSettingsForm({
  tenantId,
  workspaceId,
  initialName,
  initialSlug,
  client,
  reload = hardReload,
}: WorkspaceSettingsFormProps) {
  const [name, setName] = useState(initialName);
  const [slug, setSlug] = useState(initialSlug);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const nameError = submitted ? validateName(name) : null;
  const slugError = submitted ? validateSlug(slug) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    const nameUnchanged = name.trim() === initialName;
    const slugUnchanged = slug.trim() === initialSlug;
    const errors = {
      name: nameUnchanged ? null : validateName(name),
      slug: slugUnchanged ? null : validateSlug(slug),
    };
    if (errors.name !== null || errors.slug !== null) {
      setFailure(null);
      return;
    }
    if (nameUnchanged && slugUnchanged) {
      setFailure(null);
      return;
    }
    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserSessionClient()).updateWorkspace(
      tenantId,
      workspaceId,
      {
        ...(nameUnchanged ? {} : { name: name.trim() }),
        ...(slugUnchanged ? {} : { slug: slug.trim() }),
      },
    );
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setSubmitted(false);
    reload();
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <FieldGroup title="Workspace settings">
        <Field
          id="workspace-settings-name"
          name="name"
          label="Name"
          value={name}
          onChange={setName}
          required
          error={nameError ?? fieldErrorOf(failure, 'name')}
        />
        <Field
          id="workspace-settings-slug"
          name="slug"
          label="Handle"
          value={slug}
          onChange={setSlug}
          hint="Unique inside this organization only."
          required
          error={slugError ?? fieldErrorOf(failure, 'slug')}
        />
      </FieldGroup>
      <div>
        <SubmitButton pending={pending} pendingLabel="Saving…">
          Save changes
        </SubmitButton>
      </div>
      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}

export interface WorkspaceLifecycleControlsProps {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly status: WorkspaceStatus;
  readonly client?: SessionClient;
  readonly reload?: Reloader;
}

/**
 * Archives or restores a workspace.
 *
 * Archiving is reversible and deletes nothing, so it is the only lifecycle action offered. A
 * `suspended` workspace is an operator state this release cannot set or clear, and saying so is
 * better than showing a control that would be refused.
 */
export function WorkspaceLifecycleControls({
  tenantId,
  workspaceId,
  status,
  client,
  reload = hardReload,
}: WorkspaceLifecycleControlsProps) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  if (status === 'suspended') {
    return (
      <p className="m-0 text-sm text-[var(--color-ink-muted)]">
        This workspace is suspended for operational reasons. Archiving and restoring apply to active
        and archived workspaces; this release cannot lift a suspension.
      </p>
    );
  }

  const archiving = status === 'active';

  async function run(): Promise<void> {
    setPending(true);
    setFailure(null);
    const session = client ?? getBrowserSessionClient();
    const result = archiving
      ? await session.archiveWorkspace(tenantId, workspaceId)
      : await session.restoreWorkspace(tenantId, workspaceId);
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    reload();
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="m-0 text-sm text-[var(--color-ink-muted)]">
        {archiving
          ? 'Archiving hides the workspace from normal use and keeps every record. It can be reversed.'
          : 'This workspace is archived. Restoring it makes it available again.'}
      </p>
      <div>
        <button
          type="button"
          aria-disabled={pending}
          disabled={pending}
          onClick={() => void run()}
          className="rounded-md bg-[var(--color-caution)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
        >
          {pending ? 'Working…' : archiving ? 'Archive workspace' : 'Restore workspace'}
        </button>
      </div>
      {failure === null ? null : <FailureView failure={failure} />}
    </div>
  );
}
