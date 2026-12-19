import Link from 'next/link';
import { customerLinks, staffLinks, type PortalLink } from '@/lib/portal-nav';
import { createServerSessionClient } from '@/lib/server-session';
import { SignOutButton } from './sign-out-button';

const LINK_CLASS = 'text-[var(--color-accent)] underline';

function LinkItems({ links }: { readonly links: readonly PortalLink[] }) {
  return (
    <>
      {links.map((link) => (
        <li key={link.href}>
          <Link className={LINK_CLASS} href={link.href}>
            {link.label}
          </Link>
        </li>
      ))}
    </>
  );
}

const PUBLIC_LINKS: readonly PortalLink[] = [
  { label: 'Sign in', href: '/login' },
  { label: 'Register', href: '/register' },
];

/**
 * Primary navigation. Hidden links are presentation only; the API stays the authority.
 * Any failure to resolve the session (no cookie, expired, API unreachable) renders the
 * public links and no error detail.
 */
export async function AppNav() {
  let platformRole: string | null = null;
  let signedIn = false;

  try {
    const client = await createServerSessionClient();
    const result = await client.me();
    if (result.ok) {
      signedIn = true;
      platformRole = result.data.platformRole ?? null;
    }
  } catch {
    signedIn = false;
  }

  const staff = signedIn ? staffLinks(platformRole) : [];

  return (
    <nav aria-label="Primary">
      <ul className="m-0 flex list-none flex-wrap items-center gap-x-4 gap-y-1 p-0 text-sm">
        {signedIn ? (
          <>
            <LinkItems links={customerLinks()} />
            {staff.length > 0 ? (
              <li>
                <ul
                  aria-label="Staff"
                  className="m-0 flex list-none flex-wrap items-center gap-x-4 gap-y-1 border-l border-[var(--color-border-subtle)] p-0 pl-4"
                >
                  <li className="text-xs font-semibold tracking-wide text-[var(--color-ink-muted)] uppercase">
                    Staff
                  </li>
                  <LinkItems links={staff} />
                </ul>
              </li>
            ) : null}
            <li>
              <SignOutButton />
            </li>
          </>
        ) : (
          <LinkItems links={PUBLIC_LINKS} />
        )}
      </ul>
    </nav>
  );
}
