import type { Metadata } from 'next';
import Link from 'next/link';
import { EmptyState } from '@/components/state-view';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp, orNotReported } from '@/lib/format';
import { requireSession } from '@/lib/server-session';
import { roleLabel } from '@/lib/tenancy';

export const metadata: Metadata = {
  title: 'Account',
};

export const dynamic = 'force-dynamic';

const STATUS_LABELS: Readonly<Record<string, string>> = {
  pending_verification: 'Pending email confirmation',
  active: 'Active',
  suspended: 'Suspended',
  deletion_pending: 'Pending deletion',
};

/**
 * Account profile and security summary.
 *
 * The data comes from `GET /api/v1/auth/me`, fetched server-side with the caller's own
 * cookie. Nothing is cached and no field is invented: an unreported value says so.
 */
export default async function AccountPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const { user, memberships, platformRole } = session.me;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Account"
        description="Your identity, the state of its security controls, and the organizations you can enter."
      />

      <Panel title="Profile">
        <dl className="m-0 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <Fact label="Email address" value={user.email} mono />
          <Fact label="Display name" value={orNotReported(user.displayName)} />
          <Fact label="Account status" value={STATUS_LABELS[user.status] ?? user.status} />
          <Fact
            label="Email confirmed"
            value={user.emailVerified ? 'Confirmed' : 'Not confirmed'}
          />
          <Fact label="Created" value={formatTimestamp(user.createdAt)} />
          <Fact label="Platform role" value={orNotReported(platformRole)} />
        </dl>
      </Panel>

      <Panel
        title="Security summary"
        description="Each control is a real page backed by the API, not a placeholder."
      >
        <dl className="m-0 grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <Fact
            label="Two-factor authentication"
            value={user.mfaEnabled ? 'Enabled' : 'Not enabled'}
          />
          <div>
            <dt className="font-medium">Sessions</dt>
            <dd className="m-0">
              <Link className="text-[var(--color-accent)] underline" href="/account/sessions">
                Review and revoke live sessions
              </Link>
            </dd>
          </div>
          <div>
            <dt className="font-medium">Two-factor enrolment</dt>
            <dd className="m-0">
              <Link className="text-[var(--color-accent)] underline" href="/account/mfa">
                Manage two-factor authentication
              </Link>
            </dd>
          </div>
          <div>
            <dt className="font-medium">Password</dt>
            <dd className="m-0">
              <Link className="text-[var(--color-accent)] underline" href="/account/password">
                Change password
              </Link>
            </dd>
          </div>
        </dl>
      </Panel>

      <Panel title="Organizations" description="Memberships reported by the API for this account.">
        {memberships.length === 0 ? (
          <EmptyState
            title="No memberships"
            description="This account is not an active member of any organization yet."
          >
            <Link className="text-[var(--color-accent)] underline" href="/tenants">
              Open the organizations page
            </Link>
          </EmptyState>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-2 p-0 text-sm">
            {memberships.map((membership) => (
              <li
                key={membership.tenantId}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] pb-2 last:border-b-0 last:pb-0"
              >
                <span>
                  <Link
                    className="text-[var(--color-accent)] underline"
                    href={`/tenants/${membership.tenantId}`}
                  >
                    {membership.tenantName}
                  </Link>{' '}
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    {membership.tenantSlug}
                  </span>
                </span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  {roleLabel(membership.roleId)} · {membership.status}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title="Not available yet">
        <p className="m-0 text-sm text-[var(--color-ink-muted)]">
          Passkeys, single sign-on, and impersonation are not implemented, so no control is shown
          for them.
        </p>
      </Panel>
    </div>
  );
}

function Fact({
  label,
  value,
  mono = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}) {
  return (
    <div>
      <dt className="font-medium">{label}</dt>
      <dd className={`m-0 ${mono ? 'font-mono' : ''}`}>{value}</dd>
    </div>
  );
}
