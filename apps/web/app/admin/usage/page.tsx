import type { Metadata } from 'next';
import { adminUsageQuerySchema } from '@saas/contracts';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { SessionFailureView } from '@/components/session-failure-view';
import { StateBox } from '@/components/state-view';
import { UsageCard } from '@/components/usage-card';
import { createServerUsageClient } from '@/lib/server-usage';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import type { Settled } from '@/lib/settle';
import type { UsageSummary } from '@saas/contracts';

export const metadata: Metadata = {
  title: 'Usage administration',
};

export const dynamic = 'force-dynamic';

type SearchParams = Readonly<Record<string, string | string[] | undefined>>;

function first(value: string | readonly string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : (value as string | undefined))?.trim() ?? '';
}

/** `YYYY-MM-DD` to an ISO datetime at UTC midnight, or null when it is not a real calendar date. */
function toUtcMidnight(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return null;
  return parsed.toISOString();
}

const ZERO_UUID = '00000000-0000-4000-8000-000000000000';

const INPUT_CLASS = 'rounded-md border border-[var(--color-border-subtle)] px-3 py-2 text-sm';

function FieldError({
  id,
  message,
}: {
  readonly id: string;
  readonly message: string | undefined;
}) {
  return message === undefined ? null : (
    <span className="text-xs text-[var(--color-critical)]" id={id}>
      {message}
    </span>
  );
}

/**
 * Staff usage lookup for one tenant.
 *
 * The form is a plain GET, so a result is a shareable URL. Malformed input is reported here and never
 * reaches the API. A 403 or 404 is shown as its own notice; any other failure says the value is
 * unavailable rather than rendering a number.
 */
export default async function AdminUsagePage({
  searchParams,
}: {
  readonly searchParams: Promise<SearchParams>;
}) {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const query = await searchParams;
  const tenantId = first(query['tenantId']);
  const workspaceId = first(query['workspaceId']);
  const from = first(query['from']);
  const to = first(query['to']);

  const errors: Record<string, string> = {};
  let fromIso: string | null = null;
  let toIso: string | null = null;
  if (tenantId !== '') {
    if (!adminUsageQuerySchema.safeParse({ tenantId }).success)
      errors['tenantId'] = 'Enter a valid tenant id (UUID).';
    if (
      workspaceId !== '' &&
      !adminUsageQuerySchema.safeParse({ tenantId: ZERO_UUID, workspaceId }).success
    ) {
      errors['workspaceId'] = 'Enter a valid workspace id (UUID).';
    }
    if (from !== '') {
      fromIso = toUtcMidnight(from);
      if (fromIso === null) errors['from'] = 'Enter a valid date.';
    }
    if (to !== '') {
      toIso = toUtcMidnight(to);
      if (toIso === null) errors['to'] = 'Enter a valid date.';
    }
  }
  const invalid = Object.keys(errors).length > 0;

  let body: React.ReactNode = null;
  if (tenantId !== '' && !invalid) {
    const client = await createServerUsageClient();
    const result = await client.getAdminUsage({
      tenantId,
      ...(workspaceId === '' ? {} : { workspaceId }),
      ...(fromIso === null ? {} : { from: fromIso }),
      ...(toIso === null ? {} : { to: toIso }),
    });
    if (result.ok) {
      const usage: Settled<UsageSummary> = { kind: 'data', data: result.data };
      body = <UsageCard usage={usage} />;
    } else if (result.error.status === 401) {
      return <SessionFailureView failure={toUiFailure(result.error)} />;
    } else if (result.error.status === 403) {
      body = (
        <StateBox tone="warning" title="Not permitted" live="alert">
          <p className="m-0 text-sm">Your staff role does not allow reading usage.</p>
        </StateBox>
      );
    } else if (result.error.status === 404) {
      body = (
        <StateBox tone="info" title="Not found" live="status">
          <p className="m-0 text-sm">Tenant or workspace not found.</p>
        </StateBox>
      );
    } else {
      body = (
        <StateBox tone="error" title="Usage unavailable" live="alert">
          <p className="m-0 text-sm">Usage could not be read right now. Try again in a moment.</p>
        </StateBox>
      );
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Usage"
        description="Usage and plan limits for one organization, for the current period or a date range."
      />
      <Panel title="Look up usage">
        <form className="flex flex-wrap items-end gap-3" method="get">
          <label className="flex flex-col gap-1 text-sm" htmlFor="usage-tenant">
            <span className="font-medium">Tenant id</span>
            <input
              aria-describedby={errors['tenantId'] === undefined ? undefined : 'usage-tenant-error'}
              aria-invalid={errors['tenantId'] === undefined ? undefined : true}
              className={`${INPUT_CLASS} font-mono text-xs`}
              defaultValue={tenantId}
              id="usage-tenant"
              name="tenantId"
              required
            />
            <FieldError id="usage-tenant-error" message={errors['tenantId']} />
          </label>
          <label className="flex flex-col gap-1 text-sm" htmlFor="usage-workspace">
            <span className="font-medium">Workspace id (optional)</span>
            <input
              aria-describedby={
                errors['workspaceId'] === undefined ? undefined : 'usage-workspace-error'
              }
              aria-invalid={errors['workspaceId'] === undefined ? undefined : true}
              className={`${INPUT_CLASS} font-mono text-xs`}
              defaultValue={workspaceId}
              id="usage-workspace"
              name="workspaceId"
            />
            <FieldError id="usage-workspace-error" message={errors['workspaceId']} />
          </label>
          <label className="flex flex-col gap-1 text-sm" htmlFor="usage-from">
            <span className="font-medium">From (UTC, optional)</span>
            <input
              aria-describedby={errors['from'] === undefined ? undefined : 'usage-from-error'}
              aria-invalid={errors['from'] === undefined ? undefined : true}
              className={INPUT_CLASS}
              defaultValue={from}
              id="usage-from"
              name="from"
              type="date"
            />
            <FieldError id="usage-from-error" message={errors['from']} />
          </label>
          <label className="flex flex-col gap-1 text-sm" htmlFor="usage-to">
            <span className="font-medium">To (UTC, optional)</span>
            <input
              aria-describedby={errors['to'] === undefined ? undefined : 'usage-to-error'}
              aria-invalid={errors['to'] === undefined ? undefined : true}
              className={INPUT_CLASS}
              defaultValue={to}
              id="usage-to"
              name="to"
              type="date"
            />
            <FieldError id="usage-to-error" message={errors['to']} />
          </label>
          <button
            className="rounded-md bg-[var(--color-ink)] px-3 py-2 text-sm font-medium text-white"
            type="submit"
          >
            Show usage
          </button>
        </form>
      </Panel>
      {body}
    </div>
  );
}
