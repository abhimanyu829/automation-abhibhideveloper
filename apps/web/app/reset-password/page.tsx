import type { Metadata } from 'next';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { ResetPasswordForm } from './reset-password-form';

export const metadata: Metadata = {
  title: 'Choose a new password',
};

/** Public password-reset completion surface. */
export default async function ResetPasswordPage({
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
        title="Choose a new password"
        description="A reset link is single use. An expired or already-used link is reported as invalid and a new one has to be requested."
      />

      <Panel title="Password reset">
        <ResetPasswordForm token={token} />
      </Panel>
    </div>
  );
}
