'use client';

import { useState, type FormEvent } from 'react';
import { FailureView } from '@/components/state-view';
import {
  Field,
  FieldGroup,
  ReadOnlyValue,
  SubmitButton,
  SuccessNotice,
} from '@/components/form-parts';
import { getBrowserSessionClient } from '@/lib/browser-client';
import type { ApiResult } from '@/lib/api-client';
import { hardReload, type Reloader } from '@/lib/navigation';
import { toUiFailure, type UiFailure } from '@/lib/session-errors';
import type { MfaProof, RecoveryCodes, SessionClient } from '@/lib/session-client';
import { validatePassword, validateTotpCode } from '@/lib/validation';

/** Enrolment material returned once by the API. Never persisted anywhere. */
interface EnrollmentMaterial {
  readonly otpauthUri: string;
  readonly manualEntryKey: string;
}

export interface MfaEnrollmentPanelProps {
  /** Current state from `GET /auth/me`. */
  readonly mfaEnabled: boolean;
  readonly client?: SessionClient;
  readonly reload?: Reloader;
}

/**
 * Two-factor enrolment and recovery-code management.
 *
 * Rules this panel enforces because the API cannot enforce them for the user:
 *  - recovery codes are rendered only while they are in memory, and disappear as soon as
 *    the "I have saved these" acknowledgement is confirmed;
 *  - the acknowledgement is a real gate: the dismiss control is blocked until it is
 *    checked, so nobody can click past the only copy of their codes;
 *  - a disable or regenerate request carries a step-up proof (password or current code),
 *    and each form keeps its own fields so one never populates the other.
 */
export function MfaEnrollmentPanel({
  mfaEnabled,
  client,
  reload = hardReload,
}: MfaEnrollmentPanelProps) {
  const [material, setMaterial] = useState<EnrollmentMaterial | null>(null);
  const [codes, setCodes] = useState<readonly string[] | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [pending, setPending] = useState<'begin' | 'confirm' | 'disable' | 'regenerate' | null>(
    null,
  );
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const session = client ?? getBrowserSessionClient();

  async function beginEnrollment(): Promise<void> {
    setPending('begin');
    setFailure(null);
    setNotice(null);
    const result = await session.beginMfaEnrollment();
    setPending(null);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    setMaterial({
      otpauthUri: result.data.otpauthUri,
      manualEntryKey: result.data.manualEntryKey,
    });
    // Codes from this response are not the confirmed set, so they are not shown: the
    // only set with a defined lifetime is the one minted at confirmation.
    setCodes(null);
    setAcknowledged(false);
  }

  function dismissCodes(): void {
    // Dropped from memory: the panel cannot show them again.
    setCodes(null);
    setAcknowledged(false);
    if (!mfaEnabled) {
      reload();
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <p className="m-0 text-sm">
        Status: <strong>{mfaEnabled ? 'Enabled' : 'Not enabled'}</strong>
      </p>

      {codes === null ? null : (
        <RecoveryCodesPanel
          codes={codes}
          acknowledged={acknowledged}
          onAcknowledge={setAcknowledged}
          onDone={dismissCodes}
        />
      )}

      {notice === null ? null : <SuccessNotice>{notice}</SuccessNotice>}

      {mfaEnabled ? null : (
        <section className="flex flex-col gap-3">
          <h2 className="m-0 text-base font-semibold tracking-tight">Enrol an authenticator app</h2>
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            Enrolment is not active until a valid code is confirmed. The secret below is issued once
            and is never stored in this browser.
          </p>
          {material === null ? (
            <div>
              <button
                type="button"
                aria-disabled={pending === 'begin'}
                disabled={pending === 'begin'}
                onClick={() => void beginEnrollment()}
                className="rounded-md bg-[var(--color-ink)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
              >
                {pending === 'begin' ? 'Starting…' : 'Begin enrolment'}
              </button>
            </div>
          ) : (
            <EnrollmentForm
              material={material}
              pending={pending === 'confirm'}
              client={session}
              onConfirmed={(recoveryCodes) => {
                setMaterial(null);
                setAcknowledged(false);
                setCodes(recoveryCodes);
                setNotice(null);
              }}
              onFailure={setFailure}
            />
          )}
        </section>
      )}

      {mfaEnabled ? (
        <ProofForm
          idPrefix="regenerate"
          title="Replace recovery codes"
          description="Every previous code stops working the moment the new set is issued."
          submitLabel="Regenerate codes"
          variant="primary"
          pending={pending === 'regenerate'}
          action={(proof) => session.regenerateRecoveryCodes(proof)}
          onSuccess={(recoveryCodes) => {
            setNotice(null);
            setAcknowledged(false);
            setCodes(recoveryCodes);
          }}
          onFailure={setFailure}
        />
      ) : null}

      {mfaEnabled ? (
        <ProofForm
          idPrefix="disable"
          title="Disable two-factor authentication"
          description="Weakening account security requires a step-up proof: your current password or a current authenticator code."
          submitLabel="Disable"
          variant="danger"
          pending={pending === 'disable'}
          action={(proof) => session.disableMfa(proof)}
          onSuccess={() => {
            setCodes(null);
            setNotice('Two-factor authentication is disabled.');
            reload();
          }}
          onFailure={setFailure}
        />
      ) : null}

      {failure === null ? null : <FailureView failure={failure} />}
    </div>
  );
}

/** The one and only rendering of a freshly minted recovery-code set. */
function RecoveryCodesPanel({
  codes,
  acknowledged,
  onAcknowledge,
  onDone,
}: {
  readonly codes: readonly string[];
  readonly acknowledged: boolean;
  readonly onAcknowledge: (acknowledged: boolean) => void;
  readonly onDone: () => void;
}) {
  return (
    <section
      aria-labelledby="recovery-codes-heading"
      className="flex flex-col gap-3 rounded-lg border border-[var(--color-caution)] bg-[#fdf8ef] p-4"
    >
      <h2
        id="recovery-codes-heading"
        className="m-0 text-sm font-semibold tracking-tight text-[var(--color-caution)]"
      >
        Recovery codes — shown once
      </h2>
      <p className="m-0 text-sm text-[var(--color-ink-muted)]">
        Each code works once, in place of an authenticator code. These are the only copies the
        platform will ever show you: they cannot be retrieved again, only replaced.
      </p>
      <ReadOnlyValue
        id="recovery-codes"
        name="recoveryCodes"
        label="Recovery codes"
        value={codes.join('\n')}
        rows={Math.min(20, Math.max(4, codes.length))}
      />
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(event) => {
            onAcknowledge(event.currentTarget.checked);
          }}
        />
        <span>I have saved these recovery codes in a safe place.</span>
      </label>
      <div>
        <button
          type="button"
          aria-disabled={!acknowledged}
          disabled={!acknowledged}
          onClick={onDone}
          className="rounded-md bg-[var(--color-ink)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
        >
          Done
        </button>
      </div>
    </section>
  );
}

/** Step 2 of enrolment: prove the app is configured before the factor activates. */
function EnrollmentForm({
  material,
  pending,
  client,
  onConfirmed,
  onFailure,
}: {
  readonly material: EnrollmentMaterial;
  readonly pending: boolean;
  readonly client: SessionClient;
  readonly onConfirmed: (recoveryCodes: readonly string[]) => void;
  readonly onFailure: (failure: UiFailure) => void;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const codeError = validateTotpCode(code);
    setError(codeError);
    if (codeError !== null) {
      return;
    }
    const result = await client.confirmMfaEnrollment(code.trim());
    if (!result.ok) {
      onFailure(toUiFailure(result.error));
      return;
    }
    setCode('');
    onConfirmed(result.data.recoveryCodes);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <ReadOnlyValue
        id="mfa-manual-key"
        name="manualEntryKey"
        label="Manual entry key"
        value={material.manualEntryKey}
        rows={2}
        hint="Add this key to your authenticator app as a time-based (TOTP) account."
      />
      <ReadOnlyValue
        id="mfa-otpauth-uri"
        name="otpauthUri"
        label="Enrolment URI"
        value={material.otpauthUri}
        rows={3}
        hint="A QR image is not rendered in this release; paste this URI into an authenticator app that accepts enrolment links, or use the key above."
      />
      <FieldGroup
        title="Activate the factor"
        description="Six digits from the app. Confirmation issues the recovery codes once."
      >
        <Field
          id="mfa-confirm-code"
          name="code"
          label="Code from the app"
          value={code}
          onChange={setCode}
          autoComplete="one-time-code"
          inputMode="numeric"
          mono
          required
          error={error}
        />
      </FieldGroup>
      <div>
        <SubmitButton pending={pending} pendingLabel="Confirming…">
          Confirm and activate
        </SubmitButton>
      </div>
    </form>
  );
}

/** Step-up proof form shared by disable and regenerate. Own state per instance. */
function ProofForm({
  idPrefix,
  title,
  description,
  submitLabel,
  variant,
  pending,
  action,
  onSuccess,
  onFailure,
}: {
  readonly idPrefix: string;
  readonly title: string;
  readonly description: string;
  readonly submitLabel: string;
  readonly variant: 'primary' | 'danger';
  readonly pending: boolean;
  readonly action: (proof: MfaProof) => Promise<ApiResult<RecoveryCodes | null>>;
  readonly onSuccess: (recoveryCodes: readonly string[] | null) => void;
  readonly onFailure: (failure: UiFailure) => void;
}) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (password === '' && code.trim() === '') {
      setError('Enter your password or a current authenticator code');
      return;
    }
    const codeError = code.trim() === '' ? null : validateTotpCode(code);
    const passwordError = password === '' ? null : validatePassword(password);
    setError(codeError ?? passwordError);
    if (codeError !== null || passwordError !== null) {
      return;
    }

    const proof: MfaProof = {
      ...(password === '' ? {} : { password }),
      ...(code.trim() === '' ? {} : { code: code.trim() }),
    };
    const result = await action(proof);
    if (!result.ok) {
      onFailure(toUiFailure(result.error));
      return;
    }
    setPassword('');
    setCode('');
    setError(null);
    onSuccess(result.data === null ? null : result.data.recoveryCodes);
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(event) => void handleSubmit(event)} noValidate>
      <FieldGroup title={title} description={description}>
        <Field
          id={`${idPrefix}-password`}
          name="password"
          label="Current password"
          type="password"
          value={password}
          onChange={setPassword}
          autoComplete="current-password"
          error={error}
        />
        <Field
          id={`${idPrefix}-code`}
          name="code"
          label="Or a current authenticator code"
          value={code}
          onChange={setCode}
          autoComplete="one-time-code"
          inputMode="numeric"
          mono
        />
      </FieldGroup>
      <div>
        <SubmitButton pending={pending} pendingLabel="Working…" variant={variant}>
          {submitLabel}
        </SubmitButton>
      </div>
    </form>
  );
}
