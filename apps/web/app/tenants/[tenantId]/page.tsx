import type { Metadata } from 'next';
import Link from 'next/link';
import { EmptyState } from '@/components/state-view';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp, orNotReported } from '@/lib/format';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import {
  canAdministerTenant,
  canManageMembers,
  memberPageHref,
  roleLabel,
  statusLabel,
} from '@/lib/tenancy';
import { MemberControls } from './member-controls';
import { TenantSettingsForm, TenantStatusControls } from './tenant-forms';

export const metadata: Metadata = {
  title: 'Organization',
};

export const dynamic = 'force-dynamic';

/** Reads `?offset=` for the member listing, refusing anything that is not a row offset. */
function readOffset(raw: string | string[] | undefined): number {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) {
    return 0;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * One organization: profile, lifecycle, and members.
 *
 * Two requests, for a reason that is not laziness: `GET /tenants/:tenantId` returns the tenant
 * *profile* and deliberately carries no role, while `GET /tenants` returns the caller's
 * membership — the only place the caller's own role is exposed. The role therefore gates the
 * controls here, and an unreported role falls back to "offer nothing".
 */
export default async function TenantPage({
  params,
  searchParams,
}: {
  readonly params: Promise<{ readonly tenantId: string }>;
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tenantId } = await params;
  const offset = readOffset((await searchParams)['offset']);

  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  // The profile is fetched first: a refusal here must not be decorated with a name this
  // caller may not be allowed to see.
  const tenantResult = await session.client.getTenant(tenantId);
  if (!tenantResult.ok) {
    return <SessionFailureView failure={toUiFailure(tenantResult.error)} />;
  }
  const tenant = tenantResult.data;

  const membershipsResult = await session.client.listTenants();
  if (!membershipsResult.ok) {
    return <SessionFailureView failure={toUiFailure(membershipsResult.error)} />;
  }
  const membership = membershipsResult.data.find((entry) => entry.tenantId === tenant.id) ?? null;
  const myRole = membership?.role ?? null;

  const membersResult = await session.client.listTenantMembers(tenant.id, { offset });
  if (!membersResult.ok) {
    return <SessionFailureView failure={toUiFailure(membersResult.error)} />;
  }
  const { members, page } = membersResult.data;

  const administer = canAdministerTenant(myRole);
  const manageMembers = canManageMembers(myRole);
  const isSuspended = tenant.status === 'suspended';
  const isClosed = tenant.status === 'closed';
  const nextOffset = page.offset + members.length;
  const hasNext = nextOffset < page.total;

  return (
    <div className="flex flex-col gap-6">
      <p className="m-0 text-sm">
        <Link className="text-[var(--color-accent)] underline" href="/tenants">
          Organizations
        </Link>{' '}
        <span aria-hidden="true">/</span> {tenant.name}
      </p>

      <PageHeader
        title={tenant.name}
        description={`${tenant.slug} · ${statusLabel(tenant.status)} · your role: ${roleLabel(myRole)}`}
      />

      {isSuspended ? (
        <Panel title="Suspended">
          <p className="m-0 text-sm">
            This organization is suspended. Its workspaces are read-only until an owner or
            administrator reactivates it. Everything below is shown for reference.
          </p>
        </Panel>
      ) : null}

      <Panel title="Profile">
        <dl className="m-0 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Handle</dt>
            <dd className="m-0 font-mono text-xs">{orNotReported(tenant.slug)}</dd>
          </div>
          <div>
            <dt className="font-medium">Status</dt>
            <dd className="m-0">{statusLabel(tenant.status)}</dd>
          </div>
          <div>
            <dt className="font-medium">Created</dt>
            <dd className="m-0">{formatTimestamp(tenant.createdAt)}</dd>
          </div>
          <div>
            <dt className="font-medium">Last updated</dt>
            <dd className="m-0">{formatTimestamp(tenant.updatedAt)}</dd>
          </div>
          <div>
            <dt className="font-medium">Identifier</dt>
            <dd className="m-0 font-mono text-xs">{tenant.id}</dd>
          </div>
        </dl>
      </Panel>

      <Panel title="Settings">
        {administer && !isSuspended && !isClosed ? (
          <TenantSettingsForm
            tenantId={tenant.id}
            initialName={tenant.name}
            initialSlug={tenant.slug}
          />
        ) : (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            {isClosed
              ? 'A closed organization cannot be changed.'
              : isSuspended
                ? 'A suspended organization cannot be renamed. Reactivate it first.'
                : 'Your role does not include changing organization settings. An owner or administrator can.'}
          </p>
        )}
      </Panel>

      <Panel title="Lifecycle">
        {administer ? (
          <TenantStatusControls tenantId={tenant.id} status={tenant.status} />
        ) : (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            Suspending or reactivating an organization requires an owner or administrator role.
          </p>
        )}
      </Panel>

      <Panel
        title="Workspaces"
        description="Each workspace has its own members and its own automation environment."
      >
        <p className="m-0 text-sm">
          <Link
            className="text-[var(--color-accent)] underline"
            href={`/tenants/${tenant.id}/workspaces`}
          >
            Open the workspace list
          </Link>
        </p>
      </Panel>

      <Panel
        title="Members"
        description={`Showing ${String(members.length)} of ${String(page.total)} membership${page.total === 1 ? '' : 's'}.`}
      >
        {members.length === 0 ? (
          <EmptyState
            title="No members reported"
            description="The API reported an empty member list for this organization."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-4 p-0">
            {members.map((member) => (
              <li
                key={member.userId}
                className="flex flex-col gap-2 border-b border-[var(--color-border-subtle)] pb-4 text-sm last:border-b-0 last:pb-0"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <span>
                    <span className="font-medium">{orNotReported(member.displayName)}</span>{' '}
                    <span className="font-mono text-xs text-[var(--color-ink-muted)]">
                      {orNotReported(member.email)}
                    </span>
                  </span>
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    {roleLabel(member.role)} · {statusLabel(member.status)} · joined{' '}
                    {formatTimestamp(member.joinedAt)}
                  </span>
                </div>
                {manageMembers ? <MemberControls tenantId={tenant.id} member={member} /> : null}
              </li>
            ))}
          </ul>
        )}

        {page.total > 0 ? (
          <nav aria-label="Member pages" className="mt-4 flex flex-wrap gap-4 text-sm">
            {page.offset > 0 ? (
              <Link
                className="text-[var(--color-accent)] underline"
                href={memberPageHref(
                  `/tenants/${tenant.id}`,
                  Math.max(0, page.offset - page.limit),
                )}
              >
                Previous members
              </Link>
            ) : null}
            {hasNext ? (
              <Link
                className="text-[var(--color-accent)] underline"
                href={memberPageHref(`/tenants/${tenant.id}`, nextOffset)}
              >
                More members
              </Link>
            ) : null}
          </nav>
        ) : null}

        {manageMembers ? null : (
          <p className="mt-4 mb-0 text-sm text-[var(--color-ink-muted)]">
            Changing roles and removing members requires an owner or administrator role.
          </p>
        )}
      </Panel>
    </div>
  );
}
