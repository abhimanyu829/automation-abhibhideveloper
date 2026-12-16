import type { Metadata } from 'next';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { requireSession } from '@/lib/server-session';
import { MfaEnrollmentPanel } from './mfa-enrollment-panel';

export const metadata: Metadata = {
  title: 'Two-factor authentication',
};

export const dynamic = 'force-dynamic';

/**
 * Enrolment surface.
 *
 * `GET /api/v1/auth/me` is the only thing read here; every mutation is a real call made
 * by the panel. Passkeys and SSO are not implemented and are therefore not offered.
 */
export default async function AccountMfaPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Two-factor authentication"
        description="A time-based one-time password from an authenticator app. Recovery codes are issued once, when enrolment is confirmed."
      />

      <Panel title="Authenticator app">
        <MfaEnrollmentPanel mfaEnabled={session.me.user.mfaEnabled} />
      </Panel>

      <Panel title="Not available yet">
        <p className="m-0 text-sm text-[var(--color-ink-muted)]">
          Passkeys and single sign-on are not implemented, so no control is shown for them. A
          recovery code can still be used at the challenge page if the authenticator device is lost.
        </p>
      </Panel>
    </div>
  );
}
