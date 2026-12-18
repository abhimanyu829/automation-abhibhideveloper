import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { readWebConfig } from '@/lib/env';
import './globals.css';

export const metadata: Metadata = {
  title: {
    default: 'Automation platform — identity and tenancy',
    template: '%s · Automation platform',
  },
  description:
    'Multi-tenant automation platform. This release contains identity, tenancy, and their minimal UI. The workflow builder, billing, and AI governance are not available yet. Templates can be browsed in the marketplace; installing them is not enabled.',
  // Pre-launch: no public onboarding surface exists yet, so keep crawlers out.
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

const PRIMARY_LINKS: readonly { readonly href: string; readonly label: string }[] = [
  { href: '/', label: 'Overview' },
  { href: '/login', label: 'Sign in' },
  { href: '/register', label: 'Register' },
  { href: '/account', label: 'Account' },
  { href: '/tenants', label: 'Organizations' },
  { href: '/marketplace', label: 'Marketplace' },
  { href: '/admin/templates', label: 'Templates (staff)' },
  { href: '/admin/ai', label: 'AI (staff)' },
];

/**
 * Application shell.
 *
 * Server component by default: no client state is needed to render the layout, and it
 * deliberately knows nothing about the session. Whether a visitor is signed in is decided
 * by the page that fetches data, so this shell cannot show a stale or invented identity.
 */
export default function RootLayout({ children }: { readonly children: ReactNode }) {
  const config = readWebConfig();

  return (
    <html lang="en">
      <body className="flex min-h-screen flex-col">
        <a className="skip-link" href="#main-content">
          Skip to main content
        </a>

        <header className="border-b border-[var(--color-border-subtle)] bg-[var(--color-surface)]">
          <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-6">
            <div className="flex items-center gap-3">
              <span
                aria-hidden="true"
                className="inline-flex h-8 w-8 items-center justify-center rounded-md bg-[var(--color-accent)] font-mono text-sm font-bold text-white"
              >
                AP
              </span>
              <span className="text-sm font-semibold tracking-tight">Automation platform</span>
            </div>
            <nav aria-label="Primary">
              <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-sm">
                {PRIMARY_LINKS.map((link) => (
                  <li key={link.href}>
                    <Link className="text-[var(--color-accent)] underline" href={link.href}>
                      {link.label}
                    </Link>
                  </li>
                ))}
              </ul>
            </nav>
          </div>
        </header>

        <main
          id="main-content"
          className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 sm:px-6 sm:py-12"
        >
          {children}
        </main>

        <footer className="border-t border-[var(--color-border-subtle)] bg-[var(--color-surface)]">
          <div className="mx-auto flex w-full max-w-5xl flex-col gap-2 px-4 py-6 text-xs text-[var(--color-ink-muted)] sm:flex-row sm:items-center sm:justify-between sm:px-6">
            <p className="m-0">
              Environment: <code className="font-mono">{config.appEnv}</code>
            </p>
            <p className="m-0">
              Workflows, templates, billing, and AI settings do not exist in this release.
            </p>
          </div>
        </footer>
      </body>
    </html>
  );
}
