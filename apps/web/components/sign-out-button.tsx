'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { getBrowserSessionClient } from '../lib/browser-client';

/** Ends the session (`POST /auth/logout` with the CSRF token), then returns to the sign-in page. */
export function SignOutButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signOut(): Promise<void> {
    setPending(true);
    setFailed(false);
    try {
      const result = await getBrowserSessionClient().logout();
      if (result.ok) {
        router.push('/login');
        return;
      }
      setFailed(true);
    } catch {
      setFailed(true);
    }
    setPending(false);
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        onClick={() => {
          void signOut();
        }}
        disabled={pending}
        aria-disabled={pending}
        className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-900 hover:opacity-90 disabled:opacity-60"
      >
        {pending ? 'Signing out…' : 'Sign out'}
      </button>
      {failed ? (
        <span role="alert" className="text-sm text-red-700">
          Could not sign out. Try again.
        </span>
      ) : null}
    </span>
  );
}
