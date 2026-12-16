'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, FieldGroup, SubmitButton, SuccessNotice } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { hasErrors, validatePassword } from '@/lib/validation';

export interface ChangePasswordFormProps {
  readonly client?: SessionClient;
  readonly navigate?: Navigator;
}

/**
 * Changes the password of the signed-in account.
 *
 * The API revokes every other session and rotates the caller's own cookie, so the form
 * leaves the page rather than assuming the old cookie is still valid.
 */
export function ChangePasswordForm({ client, navigate = hardNavigate }: ChangePasswordFormProps) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [mismatch, setMismatch] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [changed, setChanged] = useState(false);

  const currentError = submitted && currentPassword === '' ? 'Enter your current password' : null;
  const newError = submitted ? validatePassword(newPassword) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    const confirmationMismatch = newPassword === confirmation ? null : 'The two passwords differ';
    setMismatch(confirmationMismatch);
    const errors = {
      current:
        currentPassword === '' ? 'Enter your current password' : validatePassword(currentPassword),
      next: validatePassword(newPassword),
    };
    if (hasErrors(errors) || confirmationMismatch !== null) {
      setFailure(null);
      return;
    }

    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserSessionClient()).changePassword(
      currentPassword,
      newPassword,
    );
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setCurrentPassword('');
    setNewPassword('');
    setConfirmation('');
    setChanged(true);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <FieldGroup
        title="Change password"
        description="Every other session of this account is revoked when the password changes."
      >
        <Field
          id="change-current-password"
          name="currentPassword"
          label="Current password"
          type="password"
          value={currentPassword}
          onChange={setCurrentPassword}
          autoComplete="current-password"
          required
          error={currentError ?? fieldErrorOf(failure, 'currentPassword')}
        />
        <Field
          id="change-new-password"
          name="newPassword"
          label="New password"
          type="password"
          value={newPassword}
          onChange={setNewPassword}
          autoComplete="new-password"
          required
          error={newError ?? fieldErrorOf(failure, 'newPassword')}
        />
        <Field
          id="change-new-password-confirmation"
          name="newPasswordConfirmation"
          label="Repeat the new password"
          type="password"
          value={confirmation}
          onChange={setConfirmation}
          autoComplete="new-password"
          required
          error={mismatch}
        />
      </FieldGroup>
      <div>
        <SubmitButton pending={pending} pendingLabel="Changing…">
          Change password
        </SubmitButton>
      </div>

      {changed ? (
        <div className="flex flex-col gap-2">
          <SuccessNotice>Password changed. Other sessions have been signed out.</SuccessNotice>
          <div>
            <button
              type="button"
              className="rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-3 py-1.5 text-sm font-medium"
              onClick={() => {
                navigate('/account');
              }}
            >
              Back to the account page
            </button>
          </div>
        </div>
      ) : null}

      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
