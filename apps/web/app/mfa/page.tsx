import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { MfaForm } from './mfa-form';

export const metadata: Metadata = {
  title: 'Two-factor challenge',
};

/**
 * Public challenge surface.
 *
 * It is public on purpose: the session exists but is only at the `primary` level, so it
 * is not yet authorized for account routes.
 */
export default function MfaPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Two-factor authentication"
        description="Your account has a second factor enrolled, so the password alone is not enough."
      />

      <Panel title="Enter a code">
        <MfaForm />
      </Panel>

      <p className="m-0 text-sm">
        <Link className="text-[var(--color-accent)] underline" href="/login">
          Back to sign in
        </Link>
      </p>
    </div>
  );
}
