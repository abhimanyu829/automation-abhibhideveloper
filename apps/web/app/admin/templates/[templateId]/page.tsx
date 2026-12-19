import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { NotFoundView } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { createServerTemplateClient } from '@/lib/server-templates';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';
import { TemplateAdminPanel } from './template-admin-panel';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  readonly params: Promise<{ readonly templateId: string }>;
}): Promise<Metadata> {
  const { templateId } = await params;
  return { title: `Template ${templateId.slice(0, 8)}` };
}

/**
 * One template, as staff see it.
 *
 * This page shows what a customer page never can: the private storage key, the checksum, the size, and
 * the validation status of every immutable version. That difference is served by the API's admin
 * projection, not by hiding fields in the browser.
 */
export default async function AdminTemplateDetailPage({
  params,
}: {
  readonly params: Promise<{ readonly templateId: string }>;
}) {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const { templateId } = await params;
  const client = await createServerTemplateClient();
  const result = await client.getAdminTemplate(templateId);

  if (!result.ok) {
    if (result.error.status === 404) {
      return <NotFoundView />;
    }
    return <SessionFailureView failure={toUiFailure(result.error)} />;
  }

  const template = result.data;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title={template.name} description={template.summary}>
        <span className="flex flex-wrap gap-3 text-sm">
          <Link className="text-[var(--color-accent)] underline" href="/admin/templates">
            All templates
          </Link>
          {template.status === 'published' ? (
            <Link
              className="text-[var(--color-accent)] underline"
              href={`/marketplace/${template.slug}`}
            >
              View the customer page
            </Link>
          ) : null}
        </span>
      </PageHeader>

      <Panel title="Status">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Status</dt>
            <dd className="m-0">{template.status.replaceAll('_', ' ')}</dd>
          </div>
          <div>
            <dt className="font-medium">Slug</dt>
            <dd className="m-0 font-mono text-xs">{template.slug}</dd>
          </div>
          <div>
            <dt className="font-medium">Published version</dt>
            <dd className="m-0 font-mono text-xs">{template.publishedVersion ?? 'none'}</dd>
          </div>
          <div>
            <dt className="font-medium">Latest version</dt>
            <dd className="m-0 font-mono text-xs">{template.latestVersion ?? 'none'}</dd>
          </div>
          <div>
            <dt className="font-medium">Created</dt>
            <dd className="m-0">{formatTimestamp(template.createdAt)}</dd>
          </div>
          <div>
            <dt className="font-medium">Published at</dt>
            <dd className="m-0">
              {template.publishedAt === null ? 'never' : formatTimestamp(template.publishedAt)}
            </dd>
          </div>
        </dl>
      </Panel>

      <TemplateAdminPanel template={template} />

      <Panel
        title="Versions"
        description="Immutable. A change produces a new version, never an overwrite."
      >
        {template.versions.length === 0 ? (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            No package has been uploaded yet.
          </p>
        ) : (
          <ul className="m-0 flex list-none flex-col gap-0 p-0">
            {template.versions.map((version) => (
              <li
                key={version.id}
                className="flex flex-col gap-1 border-b border-[var(--color-border-subtle)] py-3 first:pt-0 last:border-b-0 last:pb-0"
              >
                <span className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                  <span className="font-mono font-medium">v{version.version}</span>
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    {version.validationStatus.replaceAll('_', ' ')} &middot; workflow{' '}
                    {version.workflowFormatStatus} &middot;{' '}
                    {(version.compressedSizeBytes / 1024).toFixed(0)} KiB &middot;{' '}
                    {formatTimestamp(version.createdAt)}
                  </span>
                </span>
                <span className="font-mono text-[11px] break-all text-[var(--color-ink-muted)]">
                  sha256 {version.sha256Checksum}
                </span>
                <span className="font-mono text-[11px] break-all text-[var(--color-ink-muted)]">
                  {version.storageObjectKey}
                </span>
                <span className="text-xs text-[var(--color-ink-muted)]">
                  Activepieces {version.activepiecesMinVersion}
                  {version.activepiecesMaxVersion === null
                    ? ' or newer'
                    : ` – ${version.activepiecesMaxVersion}`}
                  {version.requiredPieces.length === 0
                    ? ''
                    : ` · requires ${version.requiredPieces.join(', ')}`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}
