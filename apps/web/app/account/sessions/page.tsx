import type { Metadata } from 'next';
import { EmptyState } from '@/components/state-view';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp, orNotReported } from '@/lib/format';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { RevokeAllSessionsButton, RevokeSessionButton } from './session-actions';

export const metadata: Metadata = {
  title: 'Sessions',
};

export const dynamic = 'force-dynamic';

/**
 * Live sessions for the account.
 *
 * `GET /api/v1/auth/sessions` reports metadata only — never a token hash, never a CSRF
 * secret — so nothing sensitive is rendered here.
 */
export default async function SessionsPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const result = await session.client.listSessions();
  if (!result.ok) {
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }

  const sessions = result.data.sessions;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Sessions"
        description="Every live session of this account. Revoking one takes effect immediately on the server."
      />

      <Panel title="Live sessions">
        {sessions.length === 0 ? (
          <EmptyState
            title="No sessions reported"
            description="The API reported no live sessions. If you just signed in, reload the page."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {sessions.map((entry) => (
              <li
                key={entry.id}
                className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--color-border-subtle)] pb-3 last:border-b-0 last:pb-0"
              >
                <div className="flex flex-col gap-1 text-sm">
                  <span className="font-medium">
                    {entry.current ? 'This session' : 'Another session'}
                  </span>
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    Client: {orNotReported(entry.clientLabel)}
                  </span>
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    Signed in {formatTimestamp(entry.createdAt)} · last seen{' '}
                    {formatTimestamp(entry.lastSeenAt)}
                  </span>
                </div>
                <RevokeSessionButton sessionId={entry.id} />
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="Sign out everywhere"
        description="Revokes every session of this account, then clears the session cookie."
      >
        <RevokeAllSessionsButton />
      </Panel>
    </div>
  );
}
