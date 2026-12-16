import type { ReactNode } from 'react';
import type { FailureKind, UiFailure } from '@/lib/session-errors';

/**
 * The one place a failure becomes a rendered state.
 *
 * Presentational only: no fetching, no redirects, no resource identity. In particular
 * the denial views take no `name` prop at all, so a caller cannot leak the tenant or
 * workspace it was refused — a 403 must not confirm that a resource exists.
 *
 * Every branch renders text, not just colour, and error text lives inside an
 * `role="alert"` region so it is announced when it appears.
 */

interface Tone {
  readonly box: string;
  readonly heading: string;
}

const TONES: Readonly<Record<'error' | 'warning' | 'info', Tone>> = {
  error: {
    box: 'border-[var(--color-critical)] bg-[#fdf3f2]',
    heading: 'text-[var(--color-critical)]',
  },
  warning: {
    box: 'border-[var(--color-caution)] bg-[#fdf8ef]',
    heading: 'text-[var(--color-caution)]',
  },
  info: {
    box: 'border-[var(--color-border-subtle)] bg-[var(--color-surface)]',
    heading: 'text-[var(--color-ink)]',
  },
};

export interface StateBoxProps {
  readonly tone: 'error' | 'warning' | 'info';
  readonly title: string;
  readonly children?: ReactNode;
  /** `alert` announces immediately; `status` is polite. */
  readonly live?: 'alert' | 'status';
}

/** Bordered message block shared by every failure and empty state. */
export function StateBox({ tone, title, children, live }: StateBoxProps) {
  const { box, heading } = TONES[tone];
  const role = live ?? 'alert';
  return (
    <section
      role={role}
      aria-live={role === 'alert' ? 'assertive' : 'polite'}
      className={`rounded-lg border ${box} p-4 sm:p-5`}
    >
      <h2 className={`m-0 text-sm font-semibold tracking-tight ${heading}`}>{title}</h2>
      <div className="mt-2 flex flex-col gap-2 text-sm text-[var(--color-ink-muted)]">
        {children}
      </div>
    </section>
  );
}

/** Accessible busy state. Used while a request is in flight. */
export function LoadingState({ what }: { readonly what: string }) {
  return (
    <div role="status" aria-live="polite" className="flex items-center gap-3">
      <span
        aria-hidden="true"
        className="h-3 w-3 animate-pulse rounded-full bg-[var(--color-ink-muted)]"
      />
      <p className="m-0 text-sm text-[var(--color-ink-muted)]">{what}</p>
    </div>
  );
}

export interface EmptyStateProps {
  readonly title: string;
  readonly description: string;
  readonly children?: ReactNode;
}

/** A real "nothing here yet" state, never a placeholder row. */
export function EmptyState({ title, description, children }: EmptyStateProps) {
  return (
    <div className="rounded-lg border border-dashed border-[var(--color-border-subtle)] p-4 sm:p-5">
      <h2 className="m-0 text-sm font-semibold tracking-tight">{title}</h2>
      <p className="mt-2 mb-0 text-sm text-[var(--color-ink-muted)]">{description}</p>
      {children === undefined ? null : <div className="mt-3">{children}</div>}
    </div>
  );
}

/**
 * Insufficient permission.
 *
 * Takes no resource name: the caller may well know one, and the answer here is
 * deliberately identical whether or not the resource exists.
 */
export function AccessDeniedView({ requestId }: { readonly requestId?: string | null }) {
  return (
    <StateBox tone="error" title="Access denied">
      <p className="m-0">Your role in this organization does not grant permission for this.</p>
      <p className="m-0">
        If you need it, ask an owner or administrator of the organization to change your role.
      </p>
      {requestId === undefined || requestId === null ? null : <RequestReference id={requestId} />}
    </StateBox>
  );
}

/** Not a member of the tenant, or the tenant is not visible. Also name-free. */
export function NotAMemberView({ requestId }: { readonly requestId?: string | null }) {
  return (
    <StateBox tone="error" title="Not a member of this organization">
      <p className="m-0">
        You are not an active member of this organization, so nothing about it is shown here.
      </p>
      {requestId === undefined || requestId === null ? null : <RequestReference id={requestId} />}
    </StateBox>
  );
}

/** Account suspended: the API refuses, the UI says so plainly. */
export function AccountSuspendedView() {
  return (
    <StateBox tone="error" title="Account suspended">
      <p className="m-0">
        This account is suspended and cannot be used. Signing in and changing security settings are
        both refused while it is suspended.
      </p>
      <p className="m-0">Contact your platform administrator if you believe this is a mistake.</p>
    </StateBox>
  );
}

/** Session expired: the caller must sign in again. */
export function SessionExpiredView() {
  return (
    <StateBox tone="warning" title="Session expired">
      <p className="m-0">Your session ended. Sign in again to continue.</p>
    </StateBox>
  );
}

/** Email address not yet confirmed. */
export function EmailUnverifiedView() {
  return (
    <StateBox tone="warning" title="Confirm your email address">
      <p className="m-0">
        This account exists but its email address is not confirmed yet. Request a new confirmation
        link and open it, then sign in.
      </p>
      <p className="m-0">
        <a className="text-[var(--color-accent)] underline" href="/verify">
          Confirm an email address
        </a>
      </p>
    </StateBox>
  );
}

/**
 * Rate limited.
 *
 * No countdown and no retry count: the API does not disclose the window, so inventing
 * one would be a lie the user can catch.
 */
export function RateLimitedView() {
  return (
    <StateBox tone="warning" title="Too many attempts">
      <p className="m-0">
        This action has been rate limited. Wait a little while, then try again. The platform does
        not publish the exact retry window.
      </p>
    </StateBox>
  );
}

/**
 * Email delivery unavailable.
 *
 * This state exists so the UI can never claim a message was sent when the deployment has
 * no mail driver configured.
 */
export function MailUnavailableView() {
  return (
    <StateBox tone="warning" title="Email delivery is not configured">
      <p className="m-0">
        <strong>No message was sent.</strong> This deployment has no mail driver configured, so the
        platform could not deliver the email this action requires.
      </p>
      <p className="m-0">
        A platform administrator has to configure a mail driver before confirmation and recovery
        emails can be delivered.
      </p>
    </StateBox>
  );
}

/** Expired, revoked, or already-consumed single-use link. */
export function InvitationInvalidView() {
  return (
    <StateBox tone="error" title="This link is no longer valid">
      <p className="m-0">
        The link has expired, was revoked, or has already been used. Links are single use.
      </p>
      <p className="m-0">Request a new one from the page you came from.</p>
    </StateBox>
  );
}

/** A second factor is required before this route will answer. */
export function MfaRequiredView() {
  return (
    <StateBox tone="warning" title="Two-factor authentication required">
      <p className="m-0">
        This account has a second factor enrolled, so this page needs a completed challenge.
      </p>
      <p className="m-0">
        <a className="text-[var(--color-accent)] underline" href="/mfa">
          Enter an authenticator code
        </a>
      </p>
    </StateBox>
  );
}

/** MFA challenge rejected. */
export function MfaInvalidView() {
  return (
    <StateBox tone="error" title="Code not accepted">
      <p className="m-0">
        That code is not valid. Codes change every 30 seconds; a recovery code works once.
      </p>
    </StateBox>
  );
}

/** Wrong email or password. Deliberately says nothing about which. */
export function InvalidCredentialsView() {
  return (
    <StateBox tone="error" title="Sign-in failed">
      <p className="m-0">The email address or password is incorrect.</p>
    </StateBox>
  );
}

/** Server unavailable / unreachable. */
export function ServerUnavailableView({ requestId }: { readonly requestId?: string | null }) {
  return (
    <StateBox tone="error" title="Platform unavailable">
      <p className="m-0">
        The platform could not be reached, or a required service is unavailable. Nothing was
        changed. Reload the page to try again.
      </p>
      {requestId === undefined || requestId === null ? null : <RequestReference id={requestId} />}
    </StateBox>
  );
}

/** The response did not match the contract this client expects. */
export function UnexpectedResponseView({ requestId }: { readonly requestId?: string | null }) {
  return (
    <StateBox tone="error" title="Unexpected response">
      <p className="m-0">
        The platform answered with something this application could not read, so nothing is
        displayed rather than something wrong.
      </p>
      {requestId === undefined || requestId === null ? null : <RequestReference id={requestId} />}
    </StateBox>
  );
}

/** The resource does not exist, or is not visible. Also name-free. */
export function NotFoundView() {
  return (
    <StateBox tone="error" title="Not found">
      <p className="m-0">
        That resource does not exist, or it is not visible to the account you are signed in as.
      </p>
    </StateBox>
  );
}

/** A change conflicted with the current state. */
export function ConflictView() {
  return (
    <StateBox tone="warning" title="Change not applied">
      <p className="m-0">
        That change conflicts with the current state of the record. Reload the page and try again.
      </p>
    </StateBox>
  );
}

/** A request failed the CSRF/origin check. */
export function SecurityCheckFailedView() {
  return (
    <StateBox tone="error" title="Request blocked">
      <p className="m-0">
        The security check for this request did not pass, so nothing was changed. Reload the page
        and try again.
      </p>
    </StateBox>
  );
}

/** Correlation id for support. Never a token, a secret, or a resource name. */
function RequestReference({ id }: { readonly id: string }) {
  return (
    <p className="m-0 text-xs">
      Request reference: <code className="font-mono">{id}</code>
    </p>
  );
}

/** Renders the state for a mapped failure. Every kind has its own branch. */
export function FailureView({ failure }: { readonly failure: UiFailure }) {
  const kind: FailureKind = failure.kind;
  switch (kind) {
    case 'unauthenticated':
    case 'session_expired':
      return <SessionExpiredView />;
    case 'account_suspended':
      return <AccountSuspendedView />;
    case 'email_unverified':
      return <EmailUnverifiedView />;
    case 'not_a_member':
      return <NotAMemberView requestId={failure.requestId} />;
    case 'insufficient_permission':
      return <AccessDeniedView requestId={failure.requestId} />;
    case 'security_check_failed':
      return <SecurityCheckFailedView />;
    case 'mfa_required':
      return <MfaRequiredView />;
    case 'mfa_invalid':
      return <MfaInvalidView />;
    case 'invalid_credentials':
      return <InvalidCredentialsView />;
    case 'rate_limited':
      return <RateLimitedView />;
    case 'mail_unavailable':
      return <MailUnavailableView />;
    case 'invitation_invalid':
      return <InvitationInvalidView />;
    case 'not_found':
      return <NotFoundView />;
    case 'validation_failed':
      return (
        <StateBox tone="error" title="Check the form">
          <p className="m-0">{failure.message}</p>
        </StateBox>
      );
    case 'conflict':
      return <ConflictView />;
    case 'server_unavailable':
      return <ServerUnavailableView requestId={failure.requestId} />;
    case 'unexpected_response':
      return <UnexpectedResponseView requestId={failure.requestId} />;
  }
}
