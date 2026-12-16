import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { RegisterForm } from './register-form';

export const metadata: Metadata = {
  title: 'Create an account',
};

/** Public registration surface. Never signs the caller in. */
export default function RegisterPage() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Create an account"
        description="Registration creates a pending account and sends a confirmation link. The answer is the same whether or not the address is already registered."
      />

      <Panel title="Registration">
        <RegisterForm />
      </Panel>

      <p className="m-0 text-sm">
        Already registered?{' '}
        <Link className="text-[var(--color-accent)] underline" href="/login">
          Sign in
        </Link>
      </p>
    </div>
  );
}
