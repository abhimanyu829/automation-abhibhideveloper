import type { ReactNode } from 'react';
import Link from 'next/link';

const ACCOUNT_LINKS: readonly { readonly href: string; readonly label: string }[] = [
  { href: '/account', label: 'Profile' },
  { href: '/account/sessions', label: 'Sessions' },
  { href: '/account/mfa', label: 'Two-factor authentication' },
  { href: '/account/password', label: 'Password' },
];

/**
 * Account section shell.
 *
 * Presentational only: it renders no account data, so a page below it is still the thing
 * that decides whether the session is valid. That keeps the redirect-on-401 rule in one
 * place (`requireSession`) instead of duplicating it in a layout.
 */
export default function AccountLayout({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-6">
      <nav aria-label="Account sections">
        <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-2 p-0 text-sm">
          {ACCOUNT_LINKS.map((link) => (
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
