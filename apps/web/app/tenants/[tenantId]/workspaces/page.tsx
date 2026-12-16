import type { Metadata } from 'next';
import Link from 'next/link';
import { EmptyState } from '@/components/state-view';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { canAdministerTenant, roleLabel, statusLabel } from '@/lib/tenancy';
import { CreateWorkspaceForm } from './create-workspace-form';

export const metadata: Metadata = {
  title: 'Workspaces',
};

export const dynamic = 'force-dynamic';

/**
 * Workspaces inside one organization.
 *
 * `GET /tenants/:tenantId/workspaces` filters by what the caller may enter, so an empty list
 * means "none you can see" rather than "none exist" — the copy says so instead of implying the
 * organization has no workspaces.
 */
export default async function WorkspacesPage({
  params,
}: {
  readonly params: Promise<{ readonly tenantId: string }>;
}) {
  const { tenantId } = await params;

  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const tenantResult = await session.client.getTenant(tenantId);
  if (!tenantResult.ok) {
    return <SessionFailureView failure={toUiFailure(tenantResult.error)} />;
  }
  const tenant = tenantResult.data;

  const membershipsResult = await session.client.listTenants();
  if (!membershipsResult.ok) {
    return <SessionFailureView failure={toUiFailure(membershipsResult.error)} />;
  }
  const myRole = membershipsResult.data.find((entry) => entry.tenantId === tenant.id)?.role ?? null;

  const workspacesResult = await session.client.listWorkspaces(tenant.id);
  if (!workspacesResult.ok) {
    return <SessionFailureView failure={toUiFailure(workspacesResult.error)} />;
  }
  const workspaces = workspacesResult.data;

  const administer = canAdministerTenant(myRole) && tenant.status === 'active';

  return (
    <div className="flex flex-col gap-6">
      <p className="m-0 text-sm">
        <Link className="text-[var(--color-accent)] underline" href="/tenants">
          Organizations
        </Link>{' '}
        <span aria-hidden="true">/</span>{' '}
        <Link className="text-[var(--color-accent)] underline" href={`/tenants/${tenant.id}`}>
          {tenant.name}
        </Link>{' '}
        <span aria-hidden="true">/</span> Workspaces
      </p>

      <PageHeader
        title="Workspaces"
        description={`Inside ${tenant.name} · your role here: ${roleLabel(myRole)}`}
      />

      <Panel title="Workspaces you can enter">
        {workspaces.length === 0 ? (
          <EmptyState
            title="No workspaces to show"
            description="Either this organization has no workspaces yet, or your role does not grant access to any of them. The API does not distinguish the two."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {workspaces.map((workspace) => (
              <li
                key={workspace.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 text-sm first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-col gap-0.5">
                  <Link
                    className="font-medium text-[var(--color-accent)] underline"
                    href={`/tenants/${tenant.id}/workspaces/${workspace.id}`}
                  >
                    {workspace.name}
                  </Link>
                  <span className="font-mono text-xs text-[var(--color-ink-muted)]">
                    {workspace.slug}
                  </span>
                </span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  {statusLabel(workspace.status)} · created {formatTimestamp(workspace.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="Create a workspace"
        description="The handle is derived from the name and disambiguated inside this organization."
      >
        {administer ? (
          <CreateWorkspaceForm tenantId={tenant.id} />
        ) : (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            {tenant.status === 'active'
              ? 'Creating a workspace requires an owner or administrator role in this organization.'
              : 'This organization is not active, so no workspace can be created in it.'}
          </p>
        )}
      </Panel>
    </div>
  );
}
