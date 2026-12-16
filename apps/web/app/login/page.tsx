import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionExpiredView } from '@/components/state-view';
import { LoginForm } from './login-form';

export const metadata: Metadata = {
  title: 'Sign in',
};

/** Public sign-in surface. The only state it derives from the URL is the redirect reason. */
export default async function LoginPage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | readonly string[] | undefined>>;
}) {
  const params = await searchParams;
  const rawReason = params['reason'];
  const reason = typeof rawReason === 'string' ? rawReason : null;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Sign in"
        description="Sessions are httpOnly cookies issued by the API. Nothing about your session is stored in this browser."
      />

      {reason === 'session-expired' ? <SessionExpiredView /> : null}

      <Panel title="Account credentials">
        <LoginForm />
      </Panel>

      <div className="flex flex-col gap-2 text-sm">
        <p className="m-0">
          No account yet?{' '}
          <Link className="text-[var(--color-accent)] underline" href="/register">
            Register
          </Link>
        </p>
        <p className="m-0">
          Forgotten your password?{' '}
          <Link className="text-[var(--color-accent)] underline" href="/forgot-password">
            Start a reset
          </Link>
        </p>
        <p className="m-0">
          Need to confirm your email address?{' '}
          <Link className="text-[var(--color-accent)] underline" href="/verify">
            Confirm or resend
          </Link>
        </p>
      </div>
    </div>
  );
}
