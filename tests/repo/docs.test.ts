import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exists, readFile, repoPath, repoRoot } from './helpers';

/** Counts non-empty lines, so a document cannot pass by being mostly blank. */
function substantiveLines(text: string): number {
  return text.split(/\r?\n/).filter((line) => line.trim() !== '').length;
}

const REQUIRED_DOCS: readonly (readonly [string, number])[] = [
  ['docs/architecture/system-overview.md', 60],
  ['docs/architecture/phase-1-scope.md', 40],
  ['docs/architecture/repository-structure.md', 40],
  ['docs/architecture/environment-matrix.md', 30],
  ['docs/architecture/data-boundaries.md', 40],
  ['docs/adr/0001-application-architecture.md', 40],
  ['docs/adr/0002-data-and-storage-boundaries.md', 40],
  ['docs/adr/0003-local-development-infrastructure.md', 40],
  ['docs/adr/0004-deployment-provider-and-environments.md', 40],
  ['docs/adr/0005-configuration-validation-and-migrations.md', 40],
  ['docs/adr/0006-explicit-dependency-injection-tokens.md', 40],
  ['docs/development/local-setup.md', 50],
  ['docs/development/coding-standards.md', 40],
  ['docs/development/testing-guide.md', 40],
  ['docs/development/environment-variables.md', 40],
  ['docs/operations/service-start-stop.md', 30],
  ['docs/operations/health-and-logs.md', 30],
  ['docs/operations/database-migrations.md', 40],
  ['docs/operations/backup-and-restore.md', 40],
  ['docs/operations/staging-deployment.md', 30],
  ['docs/operations/rollback.md', 30],
  ['docs/operations/secret-rotation.md', 40],
  ['docs/operations/dependency-outage.md', 40],
  ['docs/architecture/diagrams/system-boundary.md', 30],
  ['docs/architecture/edge-and-network.md', 40],
  ['docs/security/phase-1-security-baseline.md', 60],
  ['docs/phase-reports/phase-1-completion-report.md', 60],
  ['README.md', 50],
  ['SECURITY.md', 20],
  ['CONTRIBUTING.md', 40],
];

describe('documentation completeness (P1-DOC)', () => {
  it('P1-DOC-001 every required document exists and has real content', () => {
    const problems: string[] = [];

    for (const [file, minimum] of REQUIRED_DOCS) {
      if (!exists(file)) {
        problems.push(`${file} is missing`);
        continue;
      }
      const text = readFile(file);
      const lines = substantiveLines(text);
      if (lines < minimum) {
        problems.push(`${file} has only ${lines} non-empty lines (expected at least ${minimum})`);
      }
      // A document made of placeholders is not documentation.
      if (/TODO: (fill|write|describe)/i.test(text) || /<placeholder>/i.test(text)) {
        problems.push(`${file} contains a placeholder marker`);
      }
    }

    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('P1-DOC-004 architecture documents match the implemented routes and ports', () => {
    const overview = readFile('docs/architecture/system-overview.md');
    const matrix = readFile('docs/architecture/environment-matrix.md');

    // The three dependency ports are real; a doc that drifts from them misleads.
    for (const port of ['55832', '56379', '59000']) {
      expect(matrix, `environment matrix should mention port ${port}`).toContain(port);
    }
    expect(overview).toContain('/api/v1');
    expect(overview.toLowerCase()).toContain('activepieces');
  });

  it('P1-DOC-005 the operations runbooks only reference commands that exist', () => {
    const packageJson = JSON.parse(readFile('package.json')) as { scripts: Record<string, string> };
    const knownScripts = new Set(Object.keys(packageJson.scripts));
    // pnpm built-ins that a runbook may legitimately invoke.
    const builtins = new Set([
      'install',
      'exec',
      'dlx',
      'add',
      'remove',
      'run',
      'why',
      'audit',
      '--version',
    ]);

    const runbooks = [
      'docs/operations/service-start-stop.md',
      'docs/operations/health-and-logs.md',
      'docs/operations/database-migrations.md',
      'docs/operations/backup-and-restore.md',
      'docs/operations/staging-deployment.md',
      'docs/operations/rollback.md',
      'docs/operations/secret-rotation.md',
      'docs/operations/dependency-outage.md',
      'docs/development/local-setup.md',
      'docs/development/testing-guide.md',
    ];

    const problems: string[] = [];
    for (const file of runbooks) {
      const text = readFile(file);
      const referenced = new Set<string>();

      // Commands written as a shell line …
      for (const line of text.split(/\r?\n/)) {
        const command = line.replace(/^[\s$>#-]+/, '').trim();
        const match = /^pnpm ([a-z][a-z0-9:-]*)/.exec(command);
        if (match?.[1] !== undefined) {
          referenced.add(match[1]);
        }
      }
      // … and commands written inline as `pnpm something`.
      for (const match of text.matchAll(/`pnpm ([a-z][a-z0-9:-]*)/g)) {
        if (match[1] !== undefined) {
          referenced.add(match[1]);
        }
      }

      for (const name of referenced) {
        if (!knownScripts.has(name) && !builtins.has(name)) {
          problems.push(`${file} references unknown script "pnpm ${name}"`);
        }
      }
    }

    expect(problems, problems.join('\n')).toEqual([]);
  });

  it('P1-REC-001 the backup and restore instructions are complete and executable', () => {
    const doc = readFile('docs/operations/backup-and-restore.md');
    const packageJson = JSON.parse(readFile('package.json')) as { scripts: Record<string, string> };

    // Every command in the runbook has to exist as a script or as a file.
    for (const script of ['db:backup', 'db:restore']) {
      expect(doc, `runbook should document pnpm ${script}`).toContain(`pnpm ${script}`);
      expect(packageJson.scripts[script], `package.json is missing ${script}`).toBeTypeOf('string');
    }
    for (const file of [
      'infra/scripts/backup-db.mjs',
      'infra/scripts/backup-db-url.mjs',
      'infra/scripts/restore-db.mjs',
    ]) {
      expect(exists(file), file).toBe(true);
    }
    // The runbook must reach every mechanism it relies on, either by naming the
    // script or by naming the package script that wraps it.
    for (const [script, wrapper] of [
      ['backup-db.mjs', 'pnpm db:backup'],
      ['backup-db-url.mjs', 'backup-db-url.mjs'],
      ['restore-db.mjs', 'pnpm db:restore'],
    ] as const) {
      expect(
        doc.includes(script) || doc.includes(wrapper),
        `runbook should document ${script} (as the script or as \`${wrapper}\`)`,
      ).toBe(true);
    }

    // The instructions must cover the properties an operator needs: what is
    // captured, where it goes, how it is verified, and what happens to the data.
    for (const topic of ['retention', 'encrypt', 'verify', 'manifest', 'restore']) {
      expect(doc.toLowerCase(), topic).toContain(topic);
    }

    // The restore target must be explicit and separate from production.
    expect(doc).toContain('--database');
    expect(doc.toLowerCase()).toMatch(/refus|never restore into production|production target/);
  });

  it('P1-DOC-006 known limitations and external blockers are documented', () => {
    const report = readFile('docs/phase-reports/phase-1-completion-report.md');

    expect(report).toContain('Known issues');
    expect(report).toContain('External blockers');
    // The report must state the staging status honestly.
    expect(report.toLowerCase()).toMatch(/staging/);
    expect(report.toLowerCase()).toMatch(/blocked|not deployed|no staging deployment/);
  });

  it('P1-DOC-001 README links resolve to files that exist', () => {
    const readme = readFile('README.md');
    const links = [...readme.matchAll(/\]\(([^)\s]+)\)/g)].map((match) => match[1] ?? '');

    const broken: string[] = [];
    for (const link of links) {
      if (/^https?:/.test(link) || link.startsWith('#')) {
        continue;
      }
      const target = repoPath(path.normalize(link.split('#')[0] ?? ''));
      const directoryLink = link.endsWith('/');
      if (directoryLink) {
        if (!fs.existsSync(target)) {
          broken.push(link);
        }
      } else if (!fs.existsSync(target) && !fs.existsSync(`${target}.md`)) {
        broken.push(link);
      }
    }

    expect(broken, `README links that do not resolve: ${broken.join(', ')}`).toEqual([]);
  });

  it('P1-DOC-004 every ADR contains the required decision sections', () => {
    const adrDir = path.join(repoRoot, 'docs', 'adr');
    const files = fs
      .readdirSync(adrDir)
      .filter((file) => file.endsWith('.md'))
      .sort();

    expect(files).toHaveLength(6);

    for (const file of files) {
      const text = readFile(`docs/adr/${file}`);
      expect(text, file).toMatch(/^# ADR-\d{4}/m);
      expect(text, file).toContain('## Context and problem');
      expect(text, file).toContain('## Decision');
      expect(text, file).toContain('## Alternatives considered');
      expect(text, file).toContain('## Consequences');
      expect(text, file).toContain('Status:');
    }
  });

  it('P1-DOC-002 the environment reference covers the infrastructure variables too', () => {
    const doc = readFile('docs/development/environment-variables.md');

    for (const variable of [
      'POSTGRES_HOST_PORT',
      'REDIS_HOST_PORT',
      'STORAGE_HOST_PORT',
      'MIGRATION_DATABASE_URL',
      'BACKUP_DIR',
      'NEXT_PUBLIC_API_BASE_URL',
    ]) {
      expect(doc, variable).toContain(variable);
    }
  });
});
