'use client';

import { useState, type FormEvent } from 'react';
import type { AiAccessKeySummary } from '@saas/contracts';
import { FailureView } from '@/components/state-view';
import { Field, ReadOnlyValue, SubmitButton, SuccessNotice } from '@/components/form-parts';
import { getBrowserAiClient } from '@/lib/browser-ai';
import { hardReload, type Reloader } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { AiClient } from '@/lib/ai';

/**
 * Workspace AI access keys.
 *
 * The secret is shown exactly once, in the response to the issue request, and this component is the only
 * place that ever holds it. It is not stored, not cached, and not re-fetchable: the API keeps a SHA-256
 * and nothing else, so a reload would lose the value permanently — which the panel says plainly instead
 * of letting an operator discover it.
 */
export function IssueKeyForm({ client }: { readonly client?: AiClient }) {
  const [tenantId, setTenantId] = useState('');
  const [workspaceId, setWorkspaceId] = useState('');
  const [expiresInDays, setExpiresInDays] = useState('');
  const [pending, setPending] = useState(false);
  const [issuedSecret, setIssuedSecret] = useState<string | null>(null);
  const [issuedPrefix, setIssuedPrefix] = useState<string | null>(null);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPending(true);
    setFailure(null);
    setIssuedSecret(null);
    const days = expiresInDays.trim() === '' ? null : Number(expiresInDays);
    const result = await (client ?? getBrowserAiClient()).issueKey({
      tenantId: tenantId.trim(),
      workspaceId: workspaceId.trim(),
      expiresInDays: days,
    });
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setIssuedSecret(result.data.secret);
    setIssuedPrefix(result.data.keyPrefix);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void submit(event)} noValidate>
      <Field
        id="ai-key-tenant"
        name="tenantId"
        label="Organization id"
        value={tenantId}
        onChange={setTenantId}
        mono
        required
        error={fieldErrorOf(failure, 'tenantId')}
      />
      <Field
        id="ai-key-workspace"
        name="workspaceId"
        label="Workspace id"
        value={workspaceId}
        onChange={setWorkspaceId}
        mono
        required
        error={fieldErrorOf(failure, 'workspaceId')}
      />
      <Field
        id="ai-key-expiry"
        name="expiresInDays"
        label="Expires in days"
        value={expiresInDays}
        onChange={setExpiresInDays}
        inputMode="numeric"
        hint="Leave empty for a key that does not expire. Otherwise 1–365 days from now."
        error={fieldErrorOf(failure, 'expiresInDays')}
      />
      {failure === null ? null : <FailureView failure={failure} />}
      {issuedSecret === null ? null : (
        <>
          <SuccessNotice>
            Key issued. This is the only time the secret is shown; the platform stores a hash, so it
            cannot be displayed again.
          </SuccessNotice>
          <ReadOnlyValue
            id="ai-key-secret"
            name="secret"
            label={`Secret (prefix ${issuedPrefix ?? ''})`}
            value={issuedSecret}
            hint="Send it as the x-ai-key header. It identifies the workspace on its own: no tenant or workspace id is trusted from the request body."
            rows={2}
          />
        </>
      )}
      <SubmitButton pending={pending}>Issue key</SubmitButton>
    </form>
  );
}

/** Revokes one key. Revocation is a status change: the row stays as evidence. */
export function RevokeKeyButton({
  accessKey,
  client,
  reload = hardReload,
}: {
  readonly accessKey: AiAccessKeySummary;
  readonly client?: AiClient;
  readonly reload?: Reloader;
}) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);

  async function revoke(): Promise<void> {
    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserAiClient()).revokeKey(accessKey.id);
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    reload();
  }

  if (accessKey.status === 'revoked') {
    return <span className="text-xs text-[var(--color-ink-muted)]">revoked</span>;
  }

  return (
    <span className="flex flex-col gap-1">
      <button
        type="button"
        onClick={() => void revoke()}
        disabled={pending}
        aria-disabled={pending}
        className="rounded-md bg-[var(--color-critical)] px-3 py-1 text-xs font-medium text-white disabled:opacity-60"
      >
        {pending ? 'Revoking…' : 'Revoke'}
      </button>
      {failure === null ? null : <FailureView failure={failure} />}
    </span>
  );
}
