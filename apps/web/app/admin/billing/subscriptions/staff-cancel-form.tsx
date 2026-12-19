'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import { Field, SubmitButton, SuccessNotice } from '@/components/form-parts';
import type { BillingClient } from '@/lib/billing';
import { getBrowserBillingClient } from '@/lib/browser-billing';
import { hardReload, type Reloader } from '@/lib/navigation';
import { toUiFailure, type UiFailure } from '@/lib/session-errors';

/** Staff cancellation of one subscription. A reason is required and is recorded in the audit log. */
export function StaffCancelForm({
  subscriptionId,
  client,
  reload = hardReload,
}: {
  readonly subscriptionId: string;
  readonly client?: BillingClient;
  readonly reload?: Reloader;
}) {
  const [reason, setReason] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [done, setDone] = useState(false);

  const reasonError = submitted && reason.trim() === '' ? 'A reason is required.' : null;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitted(true);
    setFailure(null);
    if (reason.trim() === '') {
      return;
    }
    setPending(true);
    const result = await (client ?? getBrowserBillingClient()).adminCancelSubscription(
      subscriptionId,
      reason.trim(),
    );
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setDone(true);
    reload();
  }

  return (
    <form className="flex flex-col gap-2" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <Field
        id={`cancel-reason-${subscriptionId}`}
        name="reason"
        label="Cancellation reason"
        value={reason}
        onChange={setReason}
        required
        error={reasonError}
      />
      <div>
        <SubmitButton pending={pending} pendingLabel="Canceling…" variant="danger">
          Cancel subscription
        </SubmitButton>
      </div>
      {done ? <SuccessNotice>Cancellation requested.</SuccessNotice> : null}
      {failure === null ? null : <FailureView failure={failure} />}
    </form>
  );
}
