'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, FieldGroup, SubmitButton } from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import { fieldErrorOf, toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { SessionClient } from '@/lib/session-client';
import { validateSecondFactor } from '@/lib/validation';

export interface MfaFormProps {
  readonly client?: SessionClient;
  readonly navigate?: Navigator;
}

/**
 * Second-factor challenge.
 *
 * The API answers with a rotated session on success, so the only correct action is to
 * continue into the account. A rejected code renders its own state; it is never retried
 * silently.
 */
export function MfaForm({ client, navigate = hardNavigate }: MfaFormProps) {
  const [code, setCode] = useState('');
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [submitted, setSubmitted] = useState(false);

  const codeError = submitted ? validateSecondFactor(code) : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    if (validateSecondFactor(code) !== null) {
      setFailure(null);
      return;
    }
    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserSessionClient()).verifyMfa(code.trim());
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    navigate('/account');
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <FieldGroup
        title="Authenticator code"
        description="Six digits from your authenticator app, or one of your recovery codes. A recovery code works once."
      >
        <Field
          id="mfa-code"
          name="code"
          label="Code"
          value={code}
          onChange={setCode}
          autoComplete="one-time-code"
          inputMode="numeric"
          mono
          required
          error={codeError ?? fieldErrorOf(failure, 'code')}
        />
      </FieldGroup>
      <div>
        <SubmitButton pending={pending} pendingLabel="Checking…">
          Continue
        </SubmitButton>
      </div>

      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
