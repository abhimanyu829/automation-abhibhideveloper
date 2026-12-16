import type { Metadata } from 'next';
import Link from 'next/link';
import { EmptyState } from '@/components/state-view';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { roleLabel, statusLabel } from '@/lib/tenancy';
import { CreateTenantForm } from './create-tenant-form';

export const metadata: Metadata = {
  title: 'Organizations',
};

export const dynamic = 'force-dynamic';

/**
 * The tenant switcher.
 *
 * `GET /tenants` answers with the caller's *memberships*, not with tenants in the abstract:
 * each row already carries the tenant's name, slug and status plus the caller's own role and
 * membership status. That is why this page can render the role next to the name without a
 * second request, and why it can never show an organization the caller does not belong to.
 */
export default async function TenantsPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const result = await session.client.listTenants();
  if (!result.ok) {
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }
  const memberships = result.data;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Organizations"
        description="Organizations you belong to. Each one is a separate tenant with its own workspaces, members, and roles."
      />

      <Panel title="Your organizations">
        {memberships.length === 0 ? (
          <EmptyState
            title="You are not in an organization yet"
            description="Creating one makes you its owner. That is the only way an organization appears here: nothing is listed unless a membership exists."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {memberships.map((membership) => (
              <li
                key={membership.tenantId}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 text-sm first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-col gap-0.5">
                  <Link
                    className="font-medium text-[var(--color-accent)] underline"
                    href={`/tenants/${membership.tenantId}`}
                  >
                    {membership.tenantName}
                  </Link>
                  <span className="font-mono text-xs text-[var(--color-ink-muted)]">
                    {membership.tenantSlug}
                  </span>
                </span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  Your role: {roleLabel(membership.role)} · {statusLabel(membership.status)} ·
                  joined {formatTimestamp(membership.joinedAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="Create an organization"
        description="You become the owner, and the platform derives the URL handle from the name."
      >
        <CreateTenantForm />
      </Panel>

      <p className="m-0 text-sm text-[var(--color-ink-muted)]">
        Inviting people by email is not available in this release. There is no invitation form here
        because the acceptance flow does not exist yet.
      </p>
    </div>
  );
}
