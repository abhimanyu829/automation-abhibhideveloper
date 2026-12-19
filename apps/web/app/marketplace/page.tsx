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

export const metadata: Metadata = {
  title: 'Template marketplace',
};

export const dynamic = 'force-dynamic';

const CATEGORIES = [
  'sales',
  'marketing',
  'operations',
  'support',
  'finance',
  'engineering',
] as const;

/**
 * The marketplace.
 *
 * Everything here comes from `GET /templates`, which answers with published templates only. The page
 * therefore has no client-side filter to hide anything: a draft is not in the response, so it cannot
 * be shown by accident. Category and search are query parameters, which keeps the list shareable and
 * the server in charge of the result set.
 */
export default async function MarketplacePage({
  searchParams,
}: {
  readonly searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const params = await searchParams;
  const query = typeof params['query'] === 'string' ? params['query'].slice(0, 120) : '';
  const category = typeof params['category'] === 'string' ? params['category'] : '';

  const client = await createServerTemplateClient();
  const result = await client.listMarketplace({
    sort: 'newest',
    page: 1,
    pageSize: 20,
    ...(query === '' ? {} : { query }),
    ...(category === '' ? {} : { category: category as (typeof CATEGORIES)[number] }),
  });

  if (!result.ok) {
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }

  const { templates, total } = result.data;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Template marketplace"
        description="Automation templates published by the platform team. Browse what is available, then read each template's requirements before using it."
      />

      <Panel title="Filter">
        <form className="flex flex-wrap items-end gap-3" method="get" action="/marketplace">
          <label className="flex flex-col gap-1 text-sm" htmlFor="marketplace-query">
            <span className="font-medium">Search</span>
            <input
              className="rounded-md border border-[var(--color-border-subtle)] px-3 py-2"
              id="marketplace-query"
              name="query"
              defaultValue={query}
              placeholder="Name, summary, or tag"
            />
          </label>
          <label className="flex flex-col gap-1 text-sm" htmlFor="marketplace-category">
            <span className="font-medium">Category</span>
            <select
              className="rounded-md border border-[var(--color-border-subtle)] px-3 py-2"
              id="marketplace-category"
              name="category"
              defaultValue={category}
            >
              <option value="">All categories</option>
              {CATEGORIES.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          </label>
          <button
            className="rounded-md bg-[var(--color-accent)] px-4 py-2 text-sm font-medium text-white"
            type="submit"
          >
            Apply
          </button>
        </form>
      </Panel>

      <Panel
        title={
          total === 0 ? 'No templates' : `${total} published template${total === 1 ? '' : 's'}`
        }
        description="Only published templates appear here."
      >
        {templates.length === 0 ? (
          <EmptyState
            title="Nothing published yet"
            description="When the platform team publishes a template it appears here. Drafts and archived templates are never listed."
          />
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {templates.map((template) => (
              <li
                key={template.slug}
                className="flex flex-col gap-1 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-wrap items-baseline justify-between gap-2">
                  <Link
                    className="font-medium text-[var(--color-accent)] underline"
                    href={`/marketplace/${template.slug}`}
                  >
                    {template.name}
                  </Link>
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    v{template.version} &middot; {template.category} &middot; published{' '}
                    {formatTimestamp(template.publishedAt)}
                  </span>
                </span>
                <span className="text-sm text-[var(--color-ink-muted)]">{template.summary}</span>
                <span className="flex flex-wrap gap-2 text-xs text-[var(--color-ink-muted)]">
                  {template.tags.map((tag) => (
                    <span key={tag} className="rounded-full bg-[var(--color-surface)] px-2 py-0.5">
                      {tag}
                    </span>
                  ))}
                </span>
                {template.deploymentReady ? null : (
                  <span className="text-xs text-[var(--color-caution)]">
                    Deployment is not available in this environment yet.
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
