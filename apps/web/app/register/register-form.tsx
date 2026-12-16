'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, FieldGroup, SubmitButton, SuccessNotice } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { hasErrors, validateDisplayName, validateEmail, validatePassword } from '@/lib/validation';

export interface RegisterFormProps {
  readonly client?: SessionClient;
  readonly navigate?: Navigator;
}

/**
 * Account registration.
 *
 * Two outcomes are kept strictly apart: a `202` means the API accepted the request and
 * delivered the message, while `503 MAIL_UNAVAILABLE` means nothing was sent and the
 * form says exactly that. There is no third path that claims delivery it cannot prove.
 */
export function RegisterForm({ client, navigate = hardNavigate }: RegisterFormProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  const emailError = submitted ? validateEmail(email) : null;
  const passwordError = submitted ? validatePassword(password) : null;
  const nameError =
    submitted && displayName.trim() !== '' ? validateDisplayName(displayName) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    const errors = {
      email: validateEmail(email),
      password: validatePassword(password),
      displayName: displayName.trim() === '' ? null : validateDisplayName(displayName),
    };
    if (hasErrors(errors)) {
      setFailure(null);
      return;
    }

    setPending(true);
    setFailure(null);
    setAccepted(false);

    const result = await (client ?? getBrowserSessionClient()).register({
      email: email.trim(),
      password,
      ...(displayName.trim() === '' ? {} : { displayName: displayName.trim() }),
    });
    setPending(false);

    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setAccepted(true);
  }

  if (accepted) {
    return (
      <div className="flex flex-col gap-4">
        <SuccessNotice>
          {
            'Registration submitted. If that email address can be registered, a confirmation link is on its way to it.'
          }
        </SuccessNotice>
        <p className="m-0 text-sm text-[var(--color-ink-muted)]">
          Registration never signs you in. Open the link to confirm the address, then sign in.
        </p>
        <div>
          <button
            type="button"
            className="rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-3 py-1.5 text-sm font-medium"
            onClick={() => {
              navigate('/verify');
            }}
          >
            Confirm the address now
          </button>
        </div>
      </div>
    );
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <FieldGroup
        title="Create an account"
        description="Passwords must be at least 12 characters. Length matters more than symbols here."
      >
        <Field
          id="register-email"
          name="email"
          label="Email address"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="email"
          required
          error={emailError ?? fieldErrorOf(failure, 'email')}
        />
        <Field
          id="register-password"
          name="password"
          label="Password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="new-password"
          required
          error={passwordError ?? fieldErrorOf(failure, 'password')}
        />
        <Field
          id="register-display-name"
          name="displayName"
          label="Display name (optional)"
          value={displayName}
          onChange={setDisplayName}
          autoComplete="name"
          hint="Shown to other people in an organization. Never used as an identifier."
          error={nameError ?? fieldErrorOf(failure, 'displayName')}
        />
      </FieldGroup>

      <div>
        <SubmitButton pending={pending} pendingLabel="Submitting…">
          Create account
        </SubmitButton>
      </div>

      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
