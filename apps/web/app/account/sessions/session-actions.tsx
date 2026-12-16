'use client';

import { useState } from 'react';
import { FailureView } from '@/components/state-view';
import { toUiFailure, type UiFailure } from '@/lib/session-errors';
import { getBrowserSessionClient } from '@/lib/browser-client';
import { hardNavigate, type Navigator } from '@/lib/navigation';
import type { SessionClient } from '@/lib/session-client';

export interface SessionActionProps {
  readonly sessionId: string;
  readonly navigate?: Navigator;
  readonly client?: SessionClient;
}

/**
 * Revokes a single session.
 *
 * The API answers `204`; the page is then re-requested so the list reflects the server
 * rather than an optimistic local edit.
 */
export function RevokeSessionButton({ sessionId, navigate, client }: SessionActionProps) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const navigateTo = navigate ?? hardNavigate;

  async function revoke(): Promise<void> {
    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserSessionClient()).revokeSession(sessionId);
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    navigateTo('/account/sessions');
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-disabled={pending}
        disabled={pending}
        onClick={() => void revoke()}
        className="rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-surface)] px-3 py-1 text-xs font-medium disabled:opacity-60"
      >
        {pending ? 'Revoking…' : 'Revoke'}
      </button>
      {failure === null ? null : <FailureView failure={failure} />}
    </div>
  );
}

export interface RevokeAllSessionsProps {
  readonly navigate?: Navigator;
  readonly client?: SessionClient;
}

/**
 * Revokes every session of the account, including this one.
 *
 * The API clears both cookies, so the only honest next step is the sign-in page.
 */
export function RevokeAllSessionsButton({ navigate, client }: RevokeAllSessionsProps) {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<UiFailure | null>(null);
  const navigateTo = navigate ?? hardNavigate;

  async function revokeAll(): Promise<void> {
    setPending(true);
    setFailure(null);
    const result = await (client ?? getBrowserSessionClient()).logoutAll();
    setPending(false);
    if (!result.ok) {
      setFailure(toUiFailure(result.error));
      return;
    }
    navigateTo('/login');
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-disabled={pending}
        disabled={pending}
        onClick={() => void revokeAll()}
        className="rounded-md bg-[var(--color-critical)] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60"
      >
        {pending ? 'Signing out everywhere…' : 'Sign out of every session'}
      </button>
      <p className="m-0 text-xs text-[var(--color-ink-muted)]">
        This includes the session you are using now, so you will be returned to the sign-in page.
      </p>
      {failure === null ? null : <FailureView failure={failure} />}
    </div>
  );
}
