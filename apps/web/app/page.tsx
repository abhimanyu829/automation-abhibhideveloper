import Link from 'next/link';
import { Panel } from '@/components/panel';
import { PlatformStatusCard } from '@/components/platform-status-card';

const AVAILABLE_NOW: readonly string[] = [
  'Accounts: registration with email confirmation, sign-in, sign-out, and password reset',
  'Server-side sessions with a list of live sessions, per-session revocation, and revoke-all',
  'Two-factor authentication with an authenticator app and single-use recovery codes',
  'Multi-tenant organizations with roles, member administration, and suspension',
  'Workspaces inside an organization, with their own members and archive lifecycle',
  'API with startup-validated configuration and a versioned /api/v1 surface',
  'PostgreSQL connectivity, a least-privilege runtime role, row-level security, and a deterministic migration pipeline',
  'Liveness, readiness, and dependency probes with bounded timeouts',
];

const NOT_AVAILABLE_YET: readonly string[] = [
  'Invitations: the acceptance flow and its delivery are not exposed in this release',
  'The embedded visual workflow builder (Activepieces integration)',
  'Workflow execution, scheduling, and run history',
  'The administrator-controlled template marketplace',
  'Subscription plans, payments, and invoices',
  'AI provider governance, budgets, and usage metering',
  'Passkeys, single sign-on, and impersonation',
];

/**
 * Landing surface.
 *
 * States exactly what exists and what does not. Nothing on this page is a placeholder
 * control: the links navigate to real pages and the only fetching element performs a live
 * readiness request.
 */
export default function HomePage() {
  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3">
        <h1 className="m-0 text-2xl font-semibold tracking-tight sm:text-3xl">
          Automation platform — engineering foundation
        </h1>
        <p className="m-0 max-w-2xl text-sm leading-relaxed text-[var(--color-ink-muted)]">
          This deployment is a multi-tenant automation product in progress. The workflow engine will
          be Activepieces, which runs as a separate system; it is not connected to this deployment
          yet. What is running today is the identity, tenancy, and infrastructure layer the product
          will be built on.
        </p>
        <p className="m-0 flex flex-wrap gap-4 text-sm">
          <Link className="font-medium text-[var(--color-accent)] underline" href="/login">
            Sign in
          </Link>
          <Link className="font-medium text-[var(--color-accent)] underline" href="/register">
            Create an account
          </Link>
          <Link className="font-medium text-[var(--color-accent)] underline" href="/tenants">
            Organizations
          </Link>
        </p>
      </section>

      <Panel
        title="Live platform status"
        description="Read directly from this deployment's API. No sample or cached values are shown."
      >
        <PlatformStatusCard />
      </Panel>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Panel title="Available in this release" description="Verified by the test suite.">
          <ul className="m-0 flex list-disc flex-col gap-2 pl-5 text-sm">
            {AVAILABLE_NOW.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </Panel>

        <Panel
          title="Not available yet"
          description="Planned for later phases. These are deliberately absent rather than stubbed."
        >
          <ul className="m-0 flex list-disc flex-col gap-2 pl-5 text-sm text-[var(--color-ink-muted)]">
            {NOT_AVAILABLE_YET.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
        </Panel>
      </div>
    </div>
  );
}
