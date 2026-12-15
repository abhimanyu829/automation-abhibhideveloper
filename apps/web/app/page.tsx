import { Panel } from '@/components/panel';
import { PlatformStatusCard } from '@/components/platform-status-card';

const AVAILABLE_NOW: readonly string[] = [
  'API with startup-validated configuration and a versioned /api/v1 surface',
  'PostgreSQL connectivity, a least-privilege runtime role, and a deterministic migration pipeline',
  'Redis connectivity with bounded retry behaviour',
  'Private S3-compatible object storage with server-side access only',
  'Structured JSON logs with request correlation and central secret redaction',
  'Liveness, readiness, and dependency probes with bounded timeouts',
  'Continuous integration: formatting, lint, type checks, tests, builds, dependency and secret scanning',
];

const NOT_AVAILABLE_YET: readonly string[] = [
  'Customer accounts, sign-in, and password recovery',
  'Tenants, workspaces, memberships, and role-based access control',
  'The administrator-controlled template marketplace',
  'The embedded visual workflow builder (Activepieces integration)',
  'Workflow execution, scheduling, and run history',
  'Subscription plans, payments, and invoices',
  'AI provider governance, budgets, and usage metering',
];

/**
 * Landing surface.
 *
 * States exactly what exists and what does not. Nothing on this page is a
 * placeholder control: the only interactive element performs a real request.
 */
export default function HomePage() {
  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3">
        <h1 className="m-0 text-2xl font-semibold tracking-tight sm:text-3xl">
          Automation platform — engineering foundation
        </h1>
        <p className="m-0 max-w-2xl text-sm leading-relaxed text-[var(--color-ink-muted)]">
          This deployment is the first phase of a multi-tenant automation product. The workflow
          engine will be Activepieces, which runs as a separate system; it is not connected to this
          deployment yet. What is running today is the infrastructure the product will be built on.
        </p>
      </section>

      <Panel
        title="Live platform status"
        description="Read directly from this deployment's API. No sample or cached values are shown."
      >
        <PlatformStatusCard />
      </Panel>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Panel title="Available in this release" description="Verified by the Phase 1 test suite.">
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
