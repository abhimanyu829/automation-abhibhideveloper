import type { Metadata } from 'next';
import Link from 'next/link';
import { EmptyState } from '@/components/state-view';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp, orNotReported } from '@/lib/format';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { canAdministerTenant, roleLabel, statusLabel } from '@/lib/tenancy';
import { WorkspaceLifecycleControls, WorkspaceSettingsForm } from './workspace-forms';

export const metadata: Metadata = {
  title: 'Workspace',
};

/** Human copy for the two automation-binding states this API can express. */
const BINDING_STATE_LABELS: Readonly<Record<string, string>> = {
  unassigned: 'No automation environment assigned',
  not_provisioned: 'Assigned but not provisioned',
};

export const dynamic = 'force-dynamic';

/**
 * One workspace: profile, settings, lifecycle, and members.
 *
 * The workspace profile, its members, and the caller's role each come from a different
 * response: `GET /tenants/:tid/workspaces/:wid` returns the workspace *and* its automation
 * binding, member administration lives on the nested `members` route, and the caller's own
 * role comes from the tenant list. The page reads all three, in that order, so a refusal on
 * the first is not decorated with data from the others.
 */
export default async function WorkspacePage({
  params,
}: {
  readonly params: Promise<{ readonly tenantId: string; readonly workspaceId: string }>;
}) {
  const { tenantId, workspaceId } = await params;

  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const workspaceResult = await session.client.getWorkspace(tenantId, workspaceId);
  if (!workspaceResult.ok) {
    return <SessionFailureView failure={toUiFailure(workspaceResult.error)} />;
  }
  const { workspace, automationBinding } = workspaceResult.data;

  const membershipsResult = await session.client.listTenants();
  if (!membershipsResult.ok) {
    return <SessionFailureView failure={toUiFailure(membershipsResult.error)} />;
  }
  const myRole = membershipsResult.data.find((entry) => entry.tenantId === tenantId)?.role ?? null;

  const membersResult = await session.client.listWorkspaceMembers(tenantId, workspace.id);
  if (!membersResult.ok) {
    return <SessionFailureView failure={toUiFailure(membersResult.error)} />;
  }
  const members = membersResult.data;

  const administer = canAdministerTenant(myRole);
  const archived = workspace.status === 'archived';

  return (
    <div className="flex flex-col gap-6">
      <p className="m-0 text-sm">
        <Link className="text-[var(--color-accent)] underline" href="/tenants">
          Organizations
        </Link>{' '}
        <span aria-hidden="true">/</span>{' '}
        <Link className="text-[var(--color-accent)] underline" href={`/tenants/${tenantId}`}>
          Organization
        </Link>{' '}
        <span aria-hidden="true">/</span>{' '}
        <Link
          className="text-[var(--color-accent)] underline"
          href={`/tenants/${tenantId}/workspaces`}
        >
          Workspaces
        </Link>{' '}
        <span aria-hidden="true">/</span> {workspace.name}
      </p>

      <PageHeader
        title={workspace.name}
        description={`${workspace.slug} · ${statusLabel(workspace.status)} · your organization role: ${roleLabel(myRole)}`}
      />

      <Panel title="Profile">
        <dl className="m-0 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Handle</dt>
            <dd className="m-0 font-mono text-xs">{orNotReported(workspace.slug)}</dd>
          </div>
          <div>
            <dt className="font-medium">Status</dt>
            <dd className="m-0">{statusLabel(workspace.status)}</dd>
          </div>
          <div>
            <dt className="font-medium">Created</dt>
            <dd className="m-0">{formatTimestamp(workspace.createdAt)}</dd>
          </div>
          <div>
            <dt className="font-medium">Last updated</dt>
            <dd className="m-0">{formatTimestamp(workspace.updatedAt)}</dd>
          </div>
          <div>
            <dt className="font-medium">Identifier</dt>
            <dd className="m-0 font-mono text-xs">{workspace.id}</dd>
          </div>
        </dl>
      </Panel>

      <Panel
        title="Automation environment"
        description="What this deployment reports about the external workflow engine for this workspace."
      >
        <dl className="m-0 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Provider</dt>
            <dd className="m-0">{orNotReported(automationBinding.provider)}</dd>
          </div>
          <div>
            <dt className="font-medium">Binding state</dt>
            <dd className="m-0">
              {BINDING_STATE_LABELS[automationBinding.state] ?? automationBinding.state}
            </dd>
          </div>
          <div>
            <dt className="font-medium">External project</dt>
            <dd className="m-0">
              {automationBinding.externalProjectRef === null
                ? 'None — no external project exists for this workspace'
                : automationBinding.externalProjectRef}
            </dd>
          </div>
        </dl>
        <p className="mt-4 mb-0 text-sm text-[var(--color-ink-muted)]">
          This release does not provision an automation environment, so no project is created and
          none is simulated. Workflows cannot be run from here.
        </p>
      </Panel>

      <Panel title="Settings">
        {administer && !archived ? (
          <WorkspaceSettingsForm
            tenantId={tenantId}
            workspaceId={workspace.id}
            initialName={workspace.name}
            initialSlug={workspace.slug}
          />
        ) : (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            {archived
              ? 'An archived workspace cannot be renamed. Restore it first.'
              : 'Changing workspace settings requires an owner or administrator role in this organization.'}
          </p>
        )}
      </Panel>

      <Panel title="Lifecycle">
        {administer ? (
          <WorkspaceLifecycleControls
            tenantId={tenantId}
            workspaceId={workspace.id}
            status={workspace.status}
          />
        ) : (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            Archiving or restoring a workspace requires an owner or administrator role in this
            organization.
          </p>
        )}
      </Panel>

      <Panel
        title="Members"
        description={`${String(members.length)} membership${members.length === 1 ? '' : 's'} reported.`}
      >
        {members.length === 0 ? (
          <EmptyState
            title="No workspace members reported"
            description="The API reported no members for this workspace, so nothing is listed rather than a placeholder."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {members.map((member) => (
              <li
                key={member.userId}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] pb-3 text-sm last:border-b-0 last:pb-0"
              >
                <span className="font-medium">{orNotReported(member.displayName)}</span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  {roleLabel(member.role)} · {statusLabel(member.status)} · joined{' '}
                  {formatTimestamp(member.joinedAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="mt-4 mb-0 text-sm text-[var(--color-ink-muted)]">
          Adding or removing a workspace member is not part of this release; this listing is
          read-only.
        </p>
      </Panel>
    </div>
  );
}
