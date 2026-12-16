'use client';

import { useState, type FormEvent } from 'react';
import { Field, FieldGroup, SubmitButton } from '@/components/form-parts';
import { FailureView } from '@/components/state-view';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { validateEmail, validatePassword } from '@/lib/validation';

export interface LoginFormProps {
  /** Injected in tests; defaults to the shared browser client. */
  readonly client?: SessionClient;
  /** Injected in tests so a passing sign-in does not navigate jsdom. */
  readonly navigate?: Navigator;
}

/**
 * Password sign-in.
 *
 * Every branch is real: a rejected input never leaves the browser, a `429` renders the
 * rate-limited state without a fabricated countdown, `403 EMAIL_UNVERIFIED` and
 * `403 ACCOUNT_SUSPENDED` render their own states, and a `mfa_required` answer sends the
 * user to the challenge page instead of pretending the sign-in completed.
 */
export function LoginForm({ client, navigate = hardNavigate }: LoginFormProps) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const emailError = submitted ? validateEmail(email) : null;
  const passwordError = submitted ? validatePassword(password) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    if (validateEmail(email) !== null || validatePassword(password) !== null) {
      // Nothing is sent: the shared contract already rejected this input.
      setFailure(null);
      return;
    }

    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserSessionClient()).login({
      email: email.trim(),
      password,
    });
    setPending(false);

    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }

    navigate(result.data.status === 'mfa_required' ? '/mfa' : '/account');
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <FieldGroup title="Sign in">
        <Field
          id="login-email"
          name="email"
          label="Email address"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="username"
          required
          error={emailError ?? fieldErrorOf(failure, 'email')}
        />
        <Field
          id="login-password"
          name="password"
          label="Password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="current-password"
          required
          error={passwordError ?? fieldErrorOf(failure, 'password')}
        />
      </FieldGroup>

      <div>
        <SubmitButton pending={pending} pendingLabel="Signing in…">
          Sign in
        </SubmitButton>
      </div>

      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
