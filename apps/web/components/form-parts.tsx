import type { ReactNode } from 'react';

/**
 * Form primitives.
 *
 * Presentational only — no hooks, no fetching — so they can be rendered by a client
 * component and asserted directly in a test. Styling reuses the existing token set and
 * utility classes rather than introducing a component library.
 */

export interface FieldProps {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly type?: 'text' | 'email' | 'password' | 'search';
  readonly value: string;
  readonly onChange: (value: string) => void;
  /** Message shown beneath the field, linked with `aria-describedby`. */
  readonly error?: string | null;
  readonly hint?: string;
  readonly autoComplete?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly inputMode?: 'text' | 'numeric';
  /** Monospace value, for keys and tokens. */
  readonly mono?: boolean;
  readonly readOnly?: boolean;
}

/** Label, input, hint and error, wired together for assistive technology. */
export function Field({
  id,
  label,
  name,
  type = 'text',
  value,
  onChange,
  error,
  hint,
  autoComplete,
  required = false,
  disabled = false,
  inputMode,
  mono = false,
  readOnly = false,
}: FieldProps) {
  const hintId = hint === undefined ? undefined : `${id}-hint`;
  const errorId = error === undefined || error === null ? undefined : `${id}-error`;
  const describedBy = [hintId, errorId].filter((part) => part !== undefined).join(' ');

  return (
    <div className="flex flex-col gap-1">
      <label className="text-sm font-medium" htmlFor={id}>
        {label}
      </label>
      {hint === undefined ? null : (
        <p id={hintId} className="m-0 text-xs text-[var(--color-ink-muted)]">
          {hint}
        </p>
      )}
      <input
        id={id}
        name={name}
        type={type}
        value={value}
        readOnly={readOnly}
        required={required}
        disabled={disabled}
        autoComplete={autoComplete}
        inputMode={inputMode}
        aria-invalid={error !== undefined && error !== null ? true : undefined}
        aria-describedby={describedBy === '' ? undefined : describedBy}
        onChange={(event) => {
          onChange(event.currentTarget.value);
        }}
        className={`rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-ink)] disabled:opacity-60 ${mono ? 'font-mono' : ''}`}
      />
      {error === undefined || error === null ? null : (
        <p id={errorId} className="m-0 text-xs font-medium text-[var(--color-critical)]">
          {error}
        </p>
      )}
    </div>
  );
}

export interface TextAreaFieldProps {
  readonly id: string;
  readonly label: string;
  readonly name: string;
  readonly value: string;
  readonly readOnly?: boolean;
  readonly rows?: number;
  readonly mono?: boolean;
  readonly hint?: string;
}

/** Read-only multi-line value: recovery codes, otpauth URI. */
export function ReadOnlyValue({
  id,
  label,
  name,
  value,
  rows = 3,
  mono = true,
  hint,
}: TextAreaFieldProps) {
  return (
    <div className="flex flex-col gap-1">
      <label className="text-sm font-medium" htmlFor={id}>
        {label}
      </label>
      {hint === undefined ? null : (
        <p className="m-0 text-xs text-[var(--color-ink-muted)]">{hint}</p>
      )}
      <textarea
        id={id}
        name={name}
        rows={rows}
        readOnly
        value={value}
        className={`rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-canvas)] px-3 py-2 text-sm text-[var(--color-ink)] ${mono ? 'font-mono' : ''}`}
      />
    </div>
  );
}

export interface SubmitButtonProps {
  readonly children: ReactNode;
  readonly pending: boolean;
  readonly disabled?: boolean;
  readonly pendingLabel?: string;
  readonly variant?: 'primary' | 'secondary' | 'danger';
}

const BUTTON_STYLES: Readonly<Record<'primary' | 'secondary' | 'danger', string>> = {
  primary: 'bg-[var(--color-ink)] text-white',
  secondary:
    'border border-[var(--color-border-subtle)] bg-[var(--color-surface)] text-[var(--color-ink)]',
  danger: 'bg-[var(--color-critical)] text-white',
};

/**
 * Submit control.
 *
 * `aria-disabled` rather than removal: the button keeps its accessible name and focus
 * while a request is in flight, so a screen-reader user is not dropped out of the form.
 */
export function SubmitButton({
  children,
  pending,
  disabled = false,
  pendingLabel,
  variant = 'primary',
}: SubmitButtonProps) {
  const blocked = pending || disabled;
  return (
    <button
      type="submit"
      aria-disabled={blocked}
      disabled={blocked}
      className={`rounded-md px-3 py-1.5 text-sm font-medium hover:opacity-90 disabled:opacity-60 ${BUTTON_STYLES[variant]}`}
    >
      {pending ? (pendingLabel ?? 'Working…') : children}
    </button>
  );
}

/** Inline success line. Never used to claim an email was sent. */
export function SuccessNotice({ children }: { readonly children: ReactNode }) {
  return (
    <p
      role="status"
      aria-live="polite"
      className="m-0 rounded-md border border-[var(--color-positive)] bg-[#f1f8f5] p-3 text-sm text-[var(--color-positive)]"
    >
      {children}
    </p>
  );
}

/** Groups related controls with a visible legend. */
export function FieldGroup({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description?: string;
  readonly children: ReactNode;
}) {
  return (
    <fieldset className="m-0 flex flex-col gap-3 border-0 p-0">
      <legend className="p-0 text-sm font-semibold tracking-tight">{title}</legend>
      {description === undefined ? null : (
        <p className="m-0 text-xs text-[var(--color-ink-muted)]">{description}</p>
      )}
      {children}
    </fieldset>
  );
}
