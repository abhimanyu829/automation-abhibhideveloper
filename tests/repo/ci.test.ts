import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { readFile, walk } from './helpers';

interface WorkflowStep {
  readonly name?: string;
  readonly run?: string;
  readonly uses?: string;
  readonly with?: Record<string, unknown>;
  readonly 'continue-on-error'?: boolean | string;
}

interface WorkflowJob {
  readonly name?: string;
  readonly needs?: string | readonly string[];
  readonly environment?: string | { readonly name?: string };
  readonly concurrency?: string | { readonly group?: string };
  readonly steps?: readonly WorkflowStep[];
}

interface Workflow {
  readonly name?: string;
  readonly on?: unknown;
  readonly jobs: Record<string, WorkflowJob>;
  readonly permissions?: Record<string, string>;
}

const ci = parse(readFile('.github/workflows/ci.yml')) as Workflow;
const staging = parse(readFile('.github/workflows/deploy-staging.yml')) as Workflow;
const production = parse(readFile('.github/workflows/deploy-production.yml')) as Workflow;

function allRuns(workflow: Workflow): string {
  return Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .map((step) => step.run ?? '')
    .join('\n');
}

describe('continuous integration pipeline (P1-CI)', () => {
  it('P1-CI-001 installs deterministically from the committed lockfile', () => {
    const qualitySteps = ci.jobs['quality']?.steps ?? [];
    const installs = qualitySteps.filter((step) => step.run?.includes('pnpm install'));

    expect(installs.length).toBeGreaterThan(0);
    for (const step of installs) {
      expect(step.run).toContain('--frozen-lockfile');
    }

    // Any install in any workflow must be frozen: an unfrozen install can
    // silently change the dependency graph during a release.
    for (const file of [
      '.github/workflows/ci.yml',
      '.github/workflows/deploy-staging.yml',
      '.github/workflows/deploy-production.yml',
    ]) {
      const text = readFile(file);
      const installLines = text
        .split(/\r?\n/)
        .filter((line) => line.includes('pnpm install') && !line.trim().startsWith('#'));
      for (const line of installLines) {
        expect(line, `${file}: ${line.trim()}`).toContain('--frozen-lockfile');
      }
    }
  });

  it('P1-CI-002 runs formatting, lint, type checking, tests, and builds', () => {
    const runs = allRuns(ci);

    for (const command of [
      'pnpm format:check',
      'pnpm lint',
      'pnpm typecheck',
      'pnpm test',
      'pnpm test:repo',
      'pnpm build',
    ]) {
      expect(runs, command).toContain(command);
    }
  });

  it('P1-CI-002 runs the integration and runtime suites against real services', () => {
    const runs = allRuns(ci);

    expect(runs).toContain('pnpm setup:env');
    expect(runs).toContain('pnpm infra:up');
    expect(runs).toContain('pnpm db:migrate');
    expect(runs).toContain('pnpm test:integration');
    expect(runs).toContain('pnpm test:runtime');
    expect(runs).toContain('pnpm infra:down');

    // Integration work must happen after the quality gate, never in parallel
    // with it, so a broken build cannot mask a failing test.
    expect(ci.jobs['integration']?.needs).toBe('quality');
  });

  it('P1-CI-003 a failing required test fails the pipeline', () => {
    // A required step fails when its command exits non-zero. Nothing may swallow
    // that: no continue-on-error, no `|| true`, no trailing `exit 0`.
    for (const file of [
      '.github/workflows/ci.yml',
      '.github/workflows/deploy-staging.yml',
      '.github/workflows/deploy-production.yml',
    ]) {
      const text = readFile(file);
      expect(text, file).not.toContain('continue-on-error');
      expect(text, file).not.toMatch(/\|\|\s*true/);
    }

    const qualitySteps = ci.jobs['quality']?.steps ?? [];
    for (const step of qualitySteps) {
      expect(step['continue-on-error']).toBeUndefined();
    }
  });

  it('P1-CI-004 a lint, type-check, or build failure fails the pipeline', () => {
    // GitHub fails a job when any of its steps exits non-zero. The only ways to
    // keep a green badge despite a broken gate are to make the step optional, to
    // neutralise the exit code, or to let the job itself continue on error — so
    // this test looks for exactly those shapes next to the three quality gates.
    const qualitySteps = ci.jobs['quality']?.steps ?? [];

    for (const command of ['pnpm lint', 'pnpm typecheck', 'pnpm build']) {
      const step = qualitySteps.find((candidate) => candidate.run?.includes(command));
      expect(step, `no quality step runs "${command}"`).toBeDefined();
      expect(step?.['continue-on-error'], command).toBeUndefined();
      expect(step?.run, command).not.toMatch(/\|\|\s*(?:true|exit 0)/);
      expect(step?.run, command).not.toMatch(/;\s*exit 0\s*$/);
      expect(JSON.stringify(step), command).not.toMatch(/"if":\s*false|if:\s*false/);
    }

    // A job-level escape hatch would make every step inside it advisory. The
    // quality job declares no such key at all.
    const quality = ci.jobs['quality'];
    expect(quality).toBeDefined();
    expect(Object.keys(quality ?? {})).not.toContain('continue-on-error');
    expect((quality?.steps ?? []).length).toBeGreaterThan(3);

    // The gates must be real steps in the workflow, in the job other jobs wait on.
    const runs = allRuns(ci);
    for (const command of ['pnpm format:check', 'pnpm lint', 'pnpm typecheck', 'pnpm build']) {
      expect(runs, command).toContain(command);
    }

    // Limitation: this verifies the workflow definition, not a live run. Proving
    // red-build behaviour end to end needs a pull request against a remote, which
    // this repository does not have yet (nothing is committed or pushed).
  });

  it('P1-CI-005 dependency vulnerability scanning runs and can fail the build', () => {
    const runs = allRuns(ci);
    expect(runs).toContain('pnpm audit --audit-level=high');
    // The scan is a plain command, so a non-zero audit result fails the job.
    expect(ci.jobs['security']).toBeDefined();
  });

  it('P1-CI-006 secret scanning runs on the working tree and in git history', () => {
    const runs = allRuns(ci);
    expect(runs).toContain('gitleaks detect');
    expect(runs).toContain('--config .gitleaks.toml');
    expect(runs).toContain('--redact');

    // The scanner must be a pinned release, not a floating download.
    expect(runs).toMatch(/GITLEAKS_VERSION=\d+\.\d+\.\d+/);

    const gitleaksConfig = readFile('.gitleaks.toml');
    expect(gitleaksConfig).toContain('[allowlist]');
    expect(gitleaksConfig).toContain('pnpm-lock');
  });

  it('P1-CI-007 the pipeline never prints a secret', () => {
    for (const file of ['.github/workflows/ci.yml']) {
      const text = readFile(file);
      // Secrets may only appear as `${{ secrets.X }}` references, and are never echoed.
      expect(text).not.toMatch(/echo\s+\$\{\{\s*secrets\./);
      expect(text).not.toContain('printenv');
      expect(text).not.toContain('set -x');
    }
  });

  it('P1-CI-008/011 images are tagged with the commit and scanned', () => {
    const text = readFile('.github/workflows/ci.yml');

    expect(text).toContain('saas-api:${{ github.sha }}');
    expect(text).toContain('saas-web:${{ github.sha }}');
    expect(text).toContain('aquasecurity/trivy-action');
    expect(text).toContain('severity: CRITICAL,HIGH');
    expect(text).toContain("exit-code: '1'");
    expect(text).toContain('ignore-unfixed');

    // The container job must verify the non-root user and the absence of a
    // populated environment file inside the image.
    const runs = allRuns(ci);
    expect(runs).toContain('--entrypoint id');
    expect(runs).toContain('test "${api_uid}" != "0"');
    expect(runs).toContain('ls -a /app');
    expect(runs).toContain('grep -E');
  });

  it('P1-CI-012 no mandatory step is allowed to fail silently', () => {
    const workflowFiles = walk('.github/workflows', ['.yml', '.yaml']);
    expect(workflowFiles.length).toBeGreaterThanOrEqual(3);

    for (const file of workflowFiles) {
      expect(readFile(file), file).not.toContain('continue-on-error');
    }
  });
});

describe('deployment workflows (P1-CI)', () => {
  it('P1-CI-009 production deployment is protected by an environment and a confirmation', () => {
    const guards = production.jobs['guard'];
    expect(guards).toBeDefined();
    expect(JSON.stringify(guards?.environment)).toContain('production');

    const guardRuns = (guards?.steps ?? []).map((step) => step.run ?? '').join('\n');
    expect(guardRuns).toContain('DEPLOY');

    const triggers = JSON.stringify(production.on ?? Object.keys(production));
    // Production must never be triggered by a pull request.
    expect(triggers).not.toContain('pull_request');
  });

  it('P1-CI-009 staging deployment is gated by an environment and fails closed', () => {
    for (const job of Object.values(staging.jobs)) {
      const environment = JSON.stringify(job.environment ?? '');
      expect(environment).toContain('staging');
    }

    const preflightRuns = (staging.jobs['preflight']?.steps ?? [])
      .map((step) => step.run ?? '')
      .join('\n');
    expect(preflightRuns).toContain('exit 1');
    expect(preflightRuns).toContain('Missing:');
  });

  it('P1-CI-010 migrations run once, before the application rollout, under a lock', () => {
    for (const workflow of [staging, production]) {
      const migrate = workflow.jobs['migrate'];
      expect(migrate).toBeDefined();
      expect(JSON.stringify(migrate?.concurrency)).toMatch(/migrations/);

      const runs = (migrate?.steps ?? []).map((step) => step.run ?? '').join('\n');
      expect(runs).toContain('db:status');
      expect(runs).toContain('db:migrate');

      // The deployment job must depend on the migration job.
      const deploy = workflow.jobs['deploy'];
      expect(JSON.stringify(deploy?.needs)).toContain('migrate');
    }

    // Production additionally requires an explicit backup before migrating.
    const productionNeeds = JSON.stringify(production.jobs['migrate']?.needs);
    expect(productionNeeds).toContain('pre-migration-backup');
    const backupRuns = (production.jobs['pre-migration-backup']?.steps ?? [])
      .map((step) => step.run ?? '')
      .join('\n');
    expect(backupRuns).toContain('backup-db-url.mjs');
  });

  it('P1-CI-010 the pre-migration backup targets the managed database, not the compose stack', () => {
    // `backup-db.mjs` shells `docker compose exec postgres pg_dump`; a release
    // runner has no compose project, so using it here would silently be unable to
    // back up a managed database.
    for (const [workflow, file] of [
      [staging, '.github/workflows/deploy-staging.yml'],
      [production, '.github/workflows/deploy-production.yml'],
    ] as const) {
      const text = readFile(file);
      expect(text, file).toContain('backup-db-url.mjs');
      expect(text, file).not.toContain('backup-db.mjs');
      expect(text, file).toContain('postgresql-client-${POSTGRES_CLIENT_MAJOR}');

      const runs = allRuns(workflow);
      expect(runs, file).toContain('pg_dump --version');
    }

    // A production backup requires the explicit production flag.
    expect(readFile('.github/workflows/deploy-production.yml')).toContain(
      'backup-db-url.mjs --allow-production',
    );
  });

  it('P1-CI-010 production migrations use the guarded script, not an environment flag', () => {
    const text = readFile('.github/workflows/deploy-production.yml');

    expect(text).toContain('pnpm db:migrate:production');
    // A lone environment variable is not a guard: the CLI requires the flag.
    expect(text).not.toContain('MIGRATION_ALLOW_PRODUCTION');

    const packageJson = JSON.parse(readFile('package.json')) as { scripts: Record<string, string> };
    expect(packageJson.scripts['db:migrate:production']).toContain('db:migrate:production');

    const apiPackage = JSON.parse(readFile('apps/api/package.json')) as {
      scripts: Record<string, string>;
    };
    expect(apiPackage.scripts['db:migrate:production']).toContain('--allow-production');
  });

  it('P1-CI-011 an existing image tag is verified, never rebuilt', () => {
    const stagingText = readFile('.github/workflows/deploy-staging.yml');

    // The build steps are conditional on the resolved mode …
    expect(stagingText).toContain("steps.mode.outputs.value == 'build'");
    expect(stagingText).toContain("steps.mode.outputs.value == 'verify'");
    expect(stagingText).toContain('docker manifest inspect');

    // … and production never builds at all: it deploys a tested artifact.
    const productionText = readFile('.github/workflows/deploy-production.yml');
    expect(productionText).not.toContain('docker build');
    expect(productionText).toContain('docker manifest inspect');
  });

  it('P1-CI-009 every variable and secret a workflow uses is asserted before use', () => {
    for (const [workflow, file] of [
      [staging, '.github/workflows/deploy-staging.yml'],
      [production, '.github/workflows/deploy-production.yml'],
    ] as const) {
      const text = readFile(file);
      const gateJob = workflow.jobs['preflight'] ?? workflow.jobs['guard'];
      expect(gateJob, file).toBeDefined();
      const gate = JSON.stringify(gateJob);

      const names = new Set<string>();
      for (const match of text.matchAll(/\$\{\{\s*(?:secrets|vars)\.([A-Z0-9_]+)\s*\}\}/g)) {
        const name = match[1];
        if (name !== undefined) {
          // `STAGING_DATABASE_URL` is asserted through its short alias.
          names.add(name.replace(/^(?:STAGING|PRODUCTION)_/, ''));
        }
      }

      expect(names.size).toBeGreaterThan(5);
      const unasserted = [...names].filter((name) => !gate.includes(name));
      expect(unasserted, `${file} uses unasserted configuration: ${unasserted.join(', ')}`).toEqual(
        [],
      );
    }
  });

  it('P1-CI-009 the workflows document that they are not yet executable', () => {
    // No provider, registry, domain, or secret store has been selected, so the
    // workflows must say so rather than pretend a deployment happened.
    expect(readFile('.github/workflows/deploy-staging.yml')).toMatch(
      /not executable|preregistered/i,
    );
    expect(readFile('.github/workflows/deploy-production.yml')).toMatch(
      /not executable|preregistered/i,
    );

    const rollouts = allRuns(staging);
    expect(rollouts).toContain('exit 1');
  });

  it('P1-CI-007 deployment credentials are federated, never long-lived cloud keys', () => {
    const text = readFile('.github/workflows/deploy-staging.yml');
    expect(text).toContain('id-token: write');
    expect(text).not.toMatch(/AWS_SECRET_ACCESS_KEY:/);
  });
});
