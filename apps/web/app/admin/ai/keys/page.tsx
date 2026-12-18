import type { Metadata } from 'next';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { EmptyState } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { createServerAiClient } from '@/lib/server-ai';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { IssueKeyForm, RevokeKeyButton } from './keys-forms';

export const metadata: Metadata = {
  title: 'AI access keys',
};

export const dynamic = 'force-dynamic';

/**
 * Workspace-scoped AI credentials.
 *
 * A key is how a machine caller (a product surface, a job, a partner integration) reaches the gateway
 * without a browser session. The key *is* the identity: the request path resolves it by hash and derives
 * the tenant and workspace from the row, so a caller cannot name someone else's workspace. Only the
 * SHA-256 is stored, and `lastUsedAt` is the only trace a key leaves.
 */
export default async function AdminAiKeysPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const client = await createServerAiClient();
  const result = await client.listKeys();
  if (!result.ok) {
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }

  const { keys } = result.data;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="AI access keys"
        description="Per-workspace credentials for machine callers. The secret is shown once, at issue, and only its hash is stored afterwards."
      />

      <Panel
        title={`${keys.length} key${keys.length === 1 ? '' : 's'}`}
        description="Revoking keeps the row: a key is evidence of who could spend, so it is never deleted."
      >
        {keys.length === 0 ? (
          <EmptyState
            title="No keys issued"
            description="Issue a key below if a machine caller needs to reach the gateway for a workspace. Browser sessions do not need one."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {keys.map((key) => (
              <li
                key={key.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-col gap-0.5">
                  <span className="font-mono text-sm">{key.keyPrefix}…</span>
                  <span className="font-mono text-xs text-[var(--color-ink-muted)]">
                    tenant {key.tenantId} · workspace {key.workspaceId}
                  </span>
                </span>
                <span className="flex flex-wrap items-center gap-3 text-xs text-[var(--color-ink-muted)]">
                  <span>
                    {key.status} · issued {formatTimestamp(key.createdAt)} · expires{' '}
                    {key.expiresAt === null ? 'never' : formatTimestamp(key.expiresAt)} · last used{' '}
                    {key.lastUsedAt === null ? 'never' : formatTimestamp(key.lastUsedAt)}
                    {key.revokedAt === null ? '' : ` · revoked ${formatTimestamp(key.revokedAt)}`}
                  </span>
                  <RevokeKeyButton accessKey={key} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="Issue a key"
        description="The workspace must belong to the organization, or the API refuses rather than attaching a key to the wrong tenant."
      >
        <IssueKeyForm />
      </Panel>
    </div>
  );
}
