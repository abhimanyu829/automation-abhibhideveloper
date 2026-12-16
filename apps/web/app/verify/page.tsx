import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { VerifyForm } from './verify-form';

export const metadata: Metadata = {
  title: 'Confirm your email address',
};

/** Public email-confirmation surface: consumes a token, or asks for a new one. */
export default async function VerifyPage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | readonly string[] | undefined>>;
}) {
  const params = await searchParams;
  const rawToken = params['token'];
  const token = typeof rawToken === 'string' ? rawToken : '';

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Confirm your email address"
        description="Confirmation links are single use and expire. An expired or already-used link is reported as invalid rather than retried."
      />

      <Panel title="Email confirmation">
        <VerifyForm token={token} />
      </Panel>

      <p className="m-0 text-sm">
        <Link className="text-[var(--color-accent)] underline" href="/login">
          Back to sign in
        </Link>
      </p>
    </div>
  );
}
