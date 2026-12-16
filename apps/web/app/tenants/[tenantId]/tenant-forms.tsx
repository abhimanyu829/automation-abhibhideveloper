'use client';

import { useState, type FormEvent } from 'react';
import type { TenantStatus } from '@saas/contracts';
import { FailureView } from '@/components/state-view';
import { Field, FieldGroup, SubmitButton } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardReload, type Reloader } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { validateName, validateSlug } from '@/lib/validation';

export interface TenantSettingsFormProps {
  readonly tenantId: string;
  readonly initialName: string;
  readonly initialSlug: string;
  readonly client?: SessionClient;
  readonly reload?: Reloader;
}

/**
 * Renames an organization.
 *
 * `PATCH /tenants/:tenantId` accepts a name, a slug, or both, and its schema is strict — the
 * body is built from the fields the user actually changed so a rename cannot smuggle a status
 * change in alongside it.
 */
export function TenantSettingsForm({
  tenantId,
  initialName,
  initialSlug,
  client,
  reload = hardReload,
}: TenantSettingsFormProps) {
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
    const result = await (client ?? getBrowserSessionClient()).updateTenant(tenantId, {
      ...(nameUnchanged ? {} : { name: name.trim() }),
      ...(slugUnchanged ? {} : { slug: slug.trim() }),
    });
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
      <FieldGroup title="Organization settings">
        <Field
          id="tenant-settings-name"
          name="name"
          label="Name"
          value={name}
          onChange={setName}
          required
          error={nameError ?? fieldErrorOf(failure, 'name')}
        />
        <Field
          id="tenant-settings-slug"
          name="slug"
          label="Handle"
          value={slug}
          onChange={setSlug}
          hint="Lowercase letters, digits and dashes. Used in URLs."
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

export interface TenantStatusControlsProps {
  readonly tenantId: string;
  readonly status: TenantStatus;
  readonly client?: SessionClient;
  readonly reload?: Reloader;
}

/**
 * Suspends or reactivates an organization.
 *
 * `closed` is terminal in the database (`tenants_status_valid`, ADR-012 §1), and no route
 * exists to reopen a tenant, so a closed tenant gets an explanation instead of a control that
 * would fail.
 */
export function TenantStatusControls({
  tenantId,
  status,
  client,
  reload = hardReload,
}: TenantStatusControlsProps) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  if (status === 'closed') {
    return (
      <p className="m-0 text-sm text-[var(--color-ink-muted)]">
        This organization is closed. Closing is permanent: no route in this release reopens a closed
        organization.
      </p>
    );
  }

  const suspending = status === 'active';

  async function run(): Promise<void> {
    setPending(true);
    setFailure(null);
    const session = client ?? getBrowserSessionClient();
    const result = suspending
      ? await session.suspendTenant(tenantId)
      : await session.reactivateTenant(tenantId);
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
        {suspending
          ? 'Suspending blocks entry for every member and makes the organization read-only. It can be reversed.'
          : 'This organization is suspended. Reactivating restores access for its members.'}
      </p>
      <div>
        <button
          type="button"
          aria-disabled={pending}
          disabled={pending}
          onClick={() => void run()}
          className="rounded-md bg-[var(--color-caution)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
        >
          {pending ? 'Working…' : suspending ? 'Suspend organization' : 'Reactivate organization'}
        </button>
      </div>
      {failure === null ? null : <FailureView failure={failure} />}
    </div>
  );
}
