import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { ForgotPasswordForm } from './forgot-password-form';

export const metadata: Metadata = {
  title: 'Reset your password',
};

/** Public "forgot password" surface. */
export default function ForgotPasswordPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Reset your password"
        description="The response is identical whether or not the address has an account, so this page cannot be used to discover who is registered."
      />

      <Panel title="Password reset">
        <ForgotPasswordForm />
      </Panel>

      <p className="m-0 text-sm">
        <Link className="text-[var(--color-accent)] underline" href="/login">
          Back to sign in
        </Link>
      </p>
    </div>
  );
}
