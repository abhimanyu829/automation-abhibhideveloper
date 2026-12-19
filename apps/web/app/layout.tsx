import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { AppNav } from '@/components/app-nav';
import { readWebConfig } from '@/lib/env';
import './globals.css';

export const metadata: Metadata = {
  title: {
    default: 'Automation platform — identity and tenancy',
    template: '%s · Automation platform',
  },
  description:
    'Multi-tenant automation platform: organizations, workspaces, template marketplace, and billing.',
  // Pre-launch: no public onboarding surface exists yet, so keep crawlers out.
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

/**
 * Application shell.
 *
 * Server component. Navigation is rendered by `AppNav`, which asks the API who the caller is.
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
            <AppNav />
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
            <p className="m-0">Availability of each feature is shown on its page.</p>
          </div>
        </footer>
      </body>
    </html>
  );
}
