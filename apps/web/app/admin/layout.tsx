import type { ReactNode } from 'react';
import Link from 'next/link';
import { SessionFailureView } from '@/components/session-failure-view';
import { StateBox } from '@/components/state-view';
import { staffLinks } from '@/lib/portal-nav';
import { requireSession } from '@/lib/server-session';

export const dynamic = 'force-dynamic';

/**
 * Shell for every staff page. It only decides what to show; each page and the API keep their own
 * authorization, so a stale link table can hide or show a link but never widen access.
 */
export default async function AdminLayout({ children }: { readonly children: ReactNode }) {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  if (session.me.platformRole === null) {
    return (
      <StateBox tone="error" title="Not permitted">
        <p className="m-0">
          This area is for platform staff. Your account does not have access to it.
        </p>
      </StateBox>
    );
  }

  const links = staffLinks(session.me.platformRole);

  return (
    <div className="flex flex-col gap-6">
      <nav aria-label="Staff">
        <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-2 p-0 text-sm">
          {links.map((link) => (
            <li key={link.href}>
              <Link className="text-[var(--color-accent)] underline" href={link.href}>
                {link.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      {children}
    </div>
  );
}
