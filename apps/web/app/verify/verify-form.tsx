'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, FieldGroup, SubmitButton, SuccessNotice } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { validateEmail, validateToken } from '@/lib/validation';

export interface VerifyFormProps {
  /** Token from the confirmation link, when the page was opened from one. */
  readonly token?: string;
  readonly client?: SessionClient;
  readonly navigate?: Navigator;
}

/**
 * Email confirmation, and the resend that always answers generically.
 *
 * A replayed or expired link is reported as invalid — it is not retried with a
 * fabricated success, and an unconfigured mail driver renders "no message was sent"
 * rather than "we sent another one".
 */
export function VerifyForm({
  token: initialToken = '',
  client,
  navigate = hardNavigate,
}: VerifyFormProps) {
  const [token, setToken] = useState(initialToken);
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState<'confirm' | 'resend' | null>(null);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [resent, setResent] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  const tokenError = submitted ? validateToken(token) : null;
  const emailError = submitted ? validateEmail(email) : null;

  async function handleConfirm(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    if (validateToken(token) !== null) {
      setFailure(null);
      return;
    }
    setPending('confirm');
    setFailure(null);
    const result = await (client ?? getBrowserSessionClient()).confirmEmailVerification(
      token.trim(),
    );
    setPending(null);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setConfirmed(true);
  }

  async function handleResend(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    if (validateEmail(email) !== null) {
      setFailure(null);
      return;
    }
    setPending('resend');
    setFailure(null);
    setResent(false);
    const result = await (client ?? getBrowserSessionClient()).requestEmailVerification(
      email.trim(),
    );
    setPending(null);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setResent(true);
  }

  if (confirmed) {
    return (
      <div className="flex flex-col gap-4">
        <SuccessNotice>Email address confirmed. Sign in to continue.</SuccessNotice>
        <div>
          <button
            type="button"
            className="rounded-md bg-[var(--color-ink)] px-3 py-1.5 text-sm font-medium text-white"
            onClick={() => {
              navigate('/login');
            }}
          >
            Go to sign in
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6">
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => void handleConfirm(event)}
        noValidate
      >
        <FieldGroup
          title="Confirm a link"
          description="Paste the confirmation token, or open the link from the email and this is filled in for you."
        >
          <Field
            id="verify-token"
            name="token"
            label="Confirmation token"
            value={token}
            onChange={setToken}
            autoComplete="one-time-code"
            mono
            required
            error={tokenError ?? fieldErrorOf(failure, 'token')}
          />
        </FieldGroup>
        <div>
          <SubmitButton pending={pending === 'confirm'} pendingLabel="Confirming…">
            Confirm email address
          </SubmitButton>
        </div>
      </form>

      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => void handleResend(event)}
        noValidate
      >
        <FieldGroup
          title="Resend the confirmation link"
          description="The answer is always the same, whether or not the address has an account."
        >
          <Field
            id="verify-email"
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
          <SubmitButton
            pending={pending === 'resend'}
            pendingLabel="Requesting…"
            variant="secondary"
          >
            Send a new link
          </SubmitButton>
        </div>
      </form>

      {resent ? (
        <SuccessNotice>
          Request accepted. If that address has an unconfirmed account, a new link has been sent to
          it.
        </SuccessNotice>
      ) : null}

      {failure === null ? null : <FailureView failure={failure} />}
    </div>
  );
}
