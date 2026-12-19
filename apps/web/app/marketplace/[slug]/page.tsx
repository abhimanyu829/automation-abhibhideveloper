import type { Metadata } from 'next';
import Link from 'next/link';
import { DeploymentPanel } from '@/components/deployment-panel';
import { PageHeader } from '@/components/page-header';
import { Panel } from '@/components/panel';
import { NotFoundView } from '@/components/state-view';
import { SessionFailureView } from '@/components/session-failure-view';
import { formatTimestamp } from '@/lib/format';
import { createServerTemplateClient } from '@/lib/server-templates';
import { requireSession } from '@/lib/server-session';
import { toUiFailure } from '@/lib/session-errors';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  readonly params: Promise<{ readonly slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  return { title: `Template ${slug}` };
}

const PRICING_LABELS: Readonly<Record<string, string>> = {
  free: 'Free',
  included: 'Included in your plan',
  paid: 'Paid',
  custom: 'Custom pricing',
};

/**
 * A published template.
 *
 * The deployment panel is rendered from the API's own `deployment` field rather than from a
 * client-side guess, so the page can never claim a capability the platform does not have. A 404 means
 * "not published or does not exist" — the API deliberately does not distinguish those to a customer.
 */
export default async function TemplateDetailPage({
  params,
}: {
  readonly params: Promise<{ readonly slug: string }>;
}) {
  const session = await requireSession();
  if (session.kind !== 'ready') {
    return <SessionFailureView failure={session.failure} />;
  }

  const { slug } = await params;
  const client = await createServerTemplateClient();
  const result = await client.getMarketplaceTemplate(slug);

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
        <Link className="text-sm text-[var(--color-accent)] underline" href="/marketplace">
          Back to the marketplace
        </Link>
      </PageHeader>

      <Panel title="About this template">
        <p className="m-0 text-sm whitespace-pre-line text-[var(--color-ink-muted)]">
          {template.description}
        </p>
        <dl className="mt-4 grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Version</dt>
            <dd className="m-0 font-mono text-xs">{template.version}</dd>
          </div>
          <div>
            <dt className="font-medium">Category</dt>
            <dd className="m-0">{template.category}</dd>
          </div>
          <div>
            <dt className="font-medium">Published</dt>
            <dd className="m-0">{formatTimestamp(template.publishedAt)}</dd>
          </div>
          <div>
            <dt className="font-medium">Pricing (informational)</dt>
            <dd className="m-0">
              {PRICING_LABELS[template.pricing.type] ?? template.pricing.type}
              {template.pricing.amount === null
                ? ''
                : ` — ${template.pricing.amount} ${template.pricing.currency ?? ''}`.trimEnd()}
              {template.pricing.note === null ? '' : ` · ${template.pricing.note}`}
            </dd>
          </div>
        </dl>
        <p className="m-0 mt-3 text-xs text-[var(--color-ink-muted)]">
          Pricing is display metadata only. Billing is not connected in this release, so nothing
          here charges you.
        </p>
      </Panel>

      <Panel title="Compatibility and requirements">
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-medium">Activepieces version</dt>
            <dd className="m-0 font-mono text-xs">
              {template.activepiecesMinVersion}
              {template.activepiecesMaxVersion === null
                ? ' or newer'
                : ` – ${template.activepiecesMaxVersion}`}
            </dd>
          </div>
        </dl>
        <h3 className="m-0 mt-4 text-sm font-semibold">Required pieces</h3>
        {template.requiredPieces.length === 0 ? (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            This template declares no external pieces.
          </p>
        ) : (
          <ul className="m-0 mt-2 flex list-disc flex-col gap-1 pl-5 text-sm">
            {template.requiredPieces.map((piece) => (
              <li key={piece} className="font-mono text-xs">
                {piece}
              </li>
            ))}
          </ul>
        )}
      </Panel>

      <Panel title="Setup instructions">
        {template.setupInstructions.length === 0 ? (
          <p className="m-0 text-sm text-[var(--color-ink-muted)]">
            The platform team has not published setup instructions for this template.
          </p>
        ) : (
          <ol className="m-0 flex list-decimal flex-col gap-1 pl-5 text-sm">
            {template.setupInstructions.map((instruction, index) => (
              <li key={`${String(index)}-${instruction.slice(0, 24)}`}>{instruction}</li>
            ))}
          </ol>
        )}
      </Panel>

      <DeploymentPanel deployment={template.deployment} />

      <Panel title="Package download">
        <p className="m-0 text-sm text-[var(--color-ink-muted)]">
          Template packages are not downloadable from the marketplace. The files stay in private
          storage, and installing a template is performed by the platform once deployment is
          enabled.
        </p>
      </Panel>
    </div>
  );
}
