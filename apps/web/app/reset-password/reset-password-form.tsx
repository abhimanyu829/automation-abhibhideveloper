'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, FieldGroup, SubmitButton } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { hasErrors, validatePassword, validateToken } from '@/lib/validation';

export interface ResetPasswordFormProps {
  /** Token from the reset link. */
  readonly token?: string;
  readonly client?: SessionClient;
  readonly navigate?: Navigator;
}

/**
 * Completes a password reset.
 *
 * The API revokes every session of the account when the reset succeeds, so this form
 * sends the user to `/login` rather than pretending they are still signed in.
 */
export function ResetPasswordForm({
  token: initialToken = '',
  client,
  navigate = hardNavigate,
}: ResetPasswordFormProps) {
  const [token, setToken] = useState(initialToken);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [submitted, setSubmitted] = useState(false);
  const [mismatch, setMismatch] = useState<string | null>(null);

  const tokenError = submitted ? validateToken(token) : null;
  const passwordError = submitted ? validatePassword(password) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    const errors = { token: validateToken(token), password: validatePassword(password) };
    const confirmationMismatch = password === confirmation ? null : 'The two passwords differ';
    setMismatch(confirmationMismatch);
    if (hasErrors(errors) || confirmationMismatch !== null) {
      setFailure(null);
      return;
    }

    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserSessionClient()).resetPassword(
      token.trim(),
      password,
    );
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    navigate('/login?reason=password-reset');
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <FieldGroup
        title="Choose a new password"
        description="At least 12 characters. Every existing session of the account is revoked when the reset completes."
      >
        <Field
          id="reset-token"
          name="token"
          label="Reset token"
          value={token}
          onChange={setToken}
          autoComplete="one-time-code"
          mono
          required
          error={tokenError ?? fieldErrorOf(failure, 'token')}
        />
        <Field
          id="reset-password"
          name="password"
          label="New password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          required
          error={passwordError ?? fieldErrorOf(failure, 'password')}
        />
        <Field
          id="reset-password-confirmation"
          name="passwordConfirmation"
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
        <SubmitButton pending={pending} pendingLabel="Resetting…">
          Set new password
        </SubmitButton>
      </div>

      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
