import Link from 'next/link';
import { redirect } from 'next/navigation';
import { Panel } from '@/components/panel';
import { PlatformStatusCard } from '@/components/platform-status-card';
import { createServerSessionClient } from '@/lib/server-session';

export const dynamic = 'force-dynamic';

/**
 * Landing surface.
 *
 * Signed-in visitors go to the dashboard. Everyone else sees a short public page: the links
 * navigate to real pages and the only fetching element performs a live readiness request.
 */
export default async function HomePage() {
  const client = await createServerSessionClient();
  const me = await client.me();
  if (me.ok) {
    redirect('/dashboard');
  }

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3">
        <h1 className="m-0 text-2xl font-semibold tracking-tight sm:text-3xl">
          Automation platform
        </h1>
        <p className="m-0 max-w-2xl text-sm leading-relaxed text-[var(--color-ink-muted)]">
          A multi-tenant automation product. The workflow engine is Activepieces, which runs as a
          separate system and is not connected to this deployment yet. The status below is read from
          this deployment.
        </p>
        <p className="m-0 flex flex-wrap gap-4 text-sm">
          <Link className="font-medium text-[var(--color-accent)] underline" href="/login">
            Sign in
          </Link>
          <Link className="font-medium text-[var(--color-accent)] underline" href="/register">
            Create an account
          </Link>
        </p>
      </section>

      <Panel
        title="Live platform status"
        description="Read directly from this deployment's API. No sample or cached values are shown."
      >
        <PlatformStatusCard />
      </Panel>
    </div>
  );
}
