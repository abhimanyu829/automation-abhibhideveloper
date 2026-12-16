import type { Metadata } from 'next';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { requireSession } from '@/lib/server-session';
import { ChangePasswordForm } from './change-password-form';

export const metadata: Metadata = {
  title: 'Change password',
};

export const dynamic = 'force-dynamic';

/** Password change for the signed-in account. */
export default async function AccountPasswordPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Change password"
        description="The current password is required, and every other session is revoked when the change succeeds."
      />

      <Panel title="Password">
        <ChangePasswordForm />
      </Panel>
    </div>
  );
}
