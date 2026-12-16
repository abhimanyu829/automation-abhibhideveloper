'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, FieldGroup, SubmitButton, SuccessNotice } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { validateEmail } from '@/lib/validation';

export interface ForgotPasswordFormProps {
  readonly client?: SessionClient;
}

/**
 * Starts a password reset.
 *
 * The acceptance message is deliberately conditional in its wording, and a missing mail
 * driver produces the explicit "no message was sent" state instead of that message.
 */
export function ForgotPasswordForm({ client }: ForgotPasswordFormProps) {
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  const emailError = submitted ? validateEmail(email) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    if (validateEmail(email) !== null) {
      setFailure(null);
      return;
    }
    setPending(true);
    setFailure(null);
    setAccepted(false);
    const result = await (client ?? getBrowserSessionClient()).forgotPassword(email.trim());
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setAccepted(true);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <FieldGroup
        title="Reset by email"
        description="If the address has an account, a single-use reset link is sent to it."
      >
        <Field
          id="forgot-email"
          name="email"
          label="Email address"
          type="email"
          value={email}
          onChange={setEmail}
          autoComplete="email"
          required
          error={emailError ?? fieldErrorOf(failure, 'email')}
        />
      </FieldGroup>
      <div>
        <SubmitButton pending={pending} pendingLabel="Requesting…">
          Send reset link
        </SubmitButton>
      </div>

      {accepted ? (
        <SuccessNotice>
          Request accepted. If that address has an account, a password reset link is on its way to
          it.
        </SuccessNotice>
      ) : null}

      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
