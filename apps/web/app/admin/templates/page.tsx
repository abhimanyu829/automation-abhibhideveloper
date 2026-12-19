import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { EmptyState } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { createServerTemplateClient } from '@/lib/server-templates';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { CreateTemplateForm } from './create-template-form';

export const metadata: Metadata = {
  title: 'Templates administration',
};

export const dynamic = 'force-dynamic';

/**
 * The administrator's template list.
 *
 * It reads `/admin/templates`, which is guarded by platform staff authority *and* a stepped-up
 * session. A customer who reaches this URL gets the API's refusal rendered as a failure view — the
 * page has no client-side permission check that could be bypassed.
 */
export default async function AdminTemplatesPage() {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const client = await createServerTemplateClient();
  const result = await client.listAdminTemplates({ page: 1, pageSize: 50 });

  if (!result.ok) {
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }

  const { templates, total } = result.data;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Templates"
        description="Create, upload, validate, publish, and archive automation templates. Only platform staff with the template permissions can see this page."
      />

      <Panel
        title={`${total} template${total === 1 ? '' : 's'}`}
        description="Every status, including drafts."
      >
        {templates.length === 0 ? (
          <EmptyState
            title="No templates yet"
            description="Create a draft below, then upload a package to it. A template becomes visible to customers only after an eligible version is published."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {templates.map((template) => (
              <li
                key={template.id}
                className="flex flex-wrap items-baseline justify-between gap-2 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-col gap-0.5">
                  <Link
                    className="font-medium text-[var(--color-accent)] underline"
                    href={`/admin/templates/${template.id}`}
                  >
                    {template.name}
                  </Link>
                  <span className="font-mono text-xs text-[var(--color-ink-muted)]">
                    {template.slug}
                  </span>
                </span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  {template.status.replaceAll('_', ' ')} &middot; {template.category} &middot;
                  latest {template.latestVersion ?? 'none'} &middot; published{' '}
                  {template.publishedVersion ?? 'no'} &middot; updated{' '}
                  {formatTimestamp(template.updatedAt)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel
        title="Create a draft"
        description="Metadata only. The package is uploaded to the draft afterwards, where it is validated before anything can be published."
      >
        <CreateTemplateForm />
      </Panel>
    </div>
  );
}
