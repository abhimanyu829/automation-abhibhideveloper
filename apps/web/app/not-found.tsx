import Link from 'next/link';
import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Page not found',
};

/** 404 surface. No internal detail about the routing table is disclosed. */
export default function NotFound() {
  return (
    <div className="flex flex-col gap-3">
      <h1 className="m-0 text-2xl font-semibold tracking-tight">Page not found</h1>
      <p className="m-0 max-w-xl text-sm text-[var(--color-ink-muted)]">
        The page you requested does not exist in this release.
      </p>
      <p className="m-0">
        <Link className="text-sm font-medium text-[var(--color-accent)] underline" href="/">
          Return to the platform overview
        </Link>
      </p>
    </div>
  );
}
