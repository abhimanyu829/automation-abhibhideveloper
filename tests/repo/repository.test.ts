import { describe, expect, it } from 'vitest';
import { exists, listFiles, readFile, readJson, repoRoot, run, walk } from './helpers';

interface Manifest {
  readonly name: string;
  readonly packageManager: string;
  readonly engines?: Readonly<Record<string, string>>;
  readonly scripts?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly dependencies?: Readonly<Record<string, string>>;
}

const rootManifest = readJson<Manifest>('package.json');

function pinnedDependencyVersion(manifestPath: string, name: string): string {
  const manifest = readJson<Manifest>(manifestPath);
  const version = manifest.dependencies?.[name] ?? manifest.devDependencies?.[name];
  if (version === undefined) {
    throw new Error(`${name} is not declared in ${manifestPath}`);
  }
  return version;
}

describe('repository layout (P1-REP)', () => {
  it('P1-REP-002 pins the Node runtime and documents it', () => {
    const nodeVersion = readFile('.node-version').trim();
    const nvmrc = readFile('.nvmrc').trim();

    expect(nodeVersion).toBe('24.22.0');
    expect(nvmrc).toBe('24.22.0');
    expect(rootManifest.engines?.['node']).toBe('>=24.22.0 <25.0.0');
    expect(readFile('README.md')).toContain('24.22.0');
  });

  it('P1-REP-003 pins the package manager and commits a lockfile', () => {
    expect(rootManifest.packageManager).toBe('pnpm@11.7.0');
    expect(rootManifest.engines?.['pnpm']).toBe('>=11.7.0 <12.0.0');
    expect(exists('pnpm-lock.yaml')).toBe(true);

    const lockfile = readFile('pnpm-lock.yaml');
    expect(lockfile).toContain('lockfileVersion');
    // A workspace lockfile must record both applications.
    expect(lockfile).toContain('apps/api');
    expect(lockfile).toContain('apps/web');

    const npmrc = readFile('.npmrc');
    expect(npmrc).toContain('save-exact=true');
    expect(npmrc).toContain('engine-strict=true');
  });

  it('P1-REP-001 the committed lockfile satisfies a frozen install', () => {
    // `--frozen-lockfile` fails if the manifest and lockfile disagree, which is
    // exactly the failure a fresh clone must never hit.
    const result = run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], {
      timeoutMs: 300_000,
    });

    expect(result.status, result.stderr).toBe(0);
  }, 300_000);

  it('P1-REP-007 every workspace manifest is present and consistent', () => {
    const workspace = readFile('pnpm-workspace.yaml');
    expect(workspace).toContain('apps/*');
    expect(workspace).toContain('packages/*');

    for (const manifest of [
      'apps/api/package.json',
      'apps/web/package.json',
      'packages/contracts/package.json',
      'packages/config/package.json',
    ]) {
      expect(exists(manifest), manifest).toBe(true);
    }

    expect(readJson<Manifest>('apps/api/package.json').name).toBe('@saas/api');
    expect(readJson<Manifest>('apps/web/package.json').name).toBe('@saas/web');
  });

  it('P1-REP-007 infrastructure-critical dependencies are pinned to exact versions', () => {
    const critical: readonly [string, string][] = [
      ['apps/api/package.json', '@nestjs/core'],
      ['apps/api/package.json', 'pg'],
      ['apps/api/package.json', 'ioredis'],
      ['apps/api/package.json', '@aws-sdk/client-s3'],
      ['apps/api/package.json', 'pino'],
      ['apps/web/package.json', 'next'],
      ['apps/web/package.json', 'react'],
      ['packages/contracts/package.json', 'zod'],
    ];

    for (const [manifest, dependency] of critical) {
      const version = pinnedDependencyVersion(manifest, dependency);
      expect(version, `${dependency} in ${manifest}`).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });

  it('P1-REP-004/005 documents every quality script', () => {
    const scripts = rootManifest.scripts ?? {};

    for (const script of [
      'format',
      'format:check',
      'lint',
      'typecheck',
      'test',
      'test:repo',
      'test:integration',
      'test:runtime',
      'test:all',
      'build',
      'check',
      'infra:up',
      'infra:down',
      'infra:status',
      'infra:logs',
      'infra:reset',
      'db:migrate',
      'db:status',
      'db:backup',
      'db:restore',
      'dev:api',
      'dev:web',
    ]) {
      expect(scripts[script], script).toBeTypeOf('string');
      expect(scripts[script], script).not.toContain('exit 0');
      expect(scripts[script], script).not.toContain('|| true');
    }
  });

  it('P1-REP-006 type checking passes for the frontend, backend, and shared packages', () => {
    // The real command, not a script-name assertion: it compiles the contracts,
    // then the API and the web application with their own strict tsconfigs.
    const result = run('pnpm', ['typecheck'], { timeoutMs: 600_000 });

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    // Silence would be indistinguishable from success, so confirm the command
    // compiles all three workspaces that have sources. pnpm does not echo the
    // `--filter` line for the filtered packages, so the composite script text and
    // the compiler's own output are checked instead. The contracts are compiled
    // through the `build:contracts` alias, which is why both scripts are read.
    const command = `${rootManifest.scripts?.['typecheck'] ?? ''} ${
      rootManifest.scripts?.['build:contracts'] ?? ''
    }`;
    for (const workspace of ['@saas/contracts', '@saas/api', '@saas/web']) {
      expect(command, `typecheck script should cover ${workspace}`).toContain(workspace);
    }
    // pnpm echoes script names and compiler invocations on stderr, so both
    // streams are inspected; an empty stream must never look like success.
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output).toContain('tsc -p tsconfig.json');
    expect(output).toContain('--noEmit');
  }, 600_000);

  it('P1-REP-003 the repository is a single, self-contained SaaS monorepo', () => {
    // The SaaS codebase must be independent of Activepieces: no Activepieces
    // package, module, submodule, or vendored source belongs in this repo.
    const topLevel = listFiles('.');
    expect(topLevel).not.toContain('activepieces');
    expect(topLevel).not.toContain('packages-activepieces');

    const manifests = walk('.', ['package.json']).filter(
      (file) => !file.startsWith('node_modules'),
    );
    for (const manifest of manifests) {
      const contents = readFile(manifest);
      expect(contents.toLowerCase(), manifest).not.toContain('@activepieces');
    }

    expect(exists('.gitmodules')).toBe(false);
  });

  it('P1-REP-008 .gitignore excludes secrets, build output, and local data', () => {
    const ignore = readFile('.gitignore');
    for (const pattern of [
      '.env',
      '.env.*',
      '!.env.example',
      'node_modules/',
      'dist/',
      '.next/',
      'coverage/',
      'artifacts/**',
      '*.log',
      '*.pem',
      '*.key',
    ]) {
      expect(ignore, pattern).toContain(pattern);
    }
  });

  it('P1-REP-009 .dockerignore excludes secrets, VCS history, and local artifacts', () => {
    const ignore = readFile('.dockerignore');
    for (const pattern of [
      '.git',
      '.env',
      '.env.*',
      'node_modules',
      '**/.next',
      '**/dist',
      'artifacts',
      'docs',
    ]) {
      expect(ignore, pattern).toContain(pattern);
    }
    // The example environment file is not needed inside an image either.
    expect(ignore).not.toContain('!.env.example');
  });

  it('P1-REP-010 no populated environment file is tracked', () => {
    const gitignore = readFile('.gitignore');
    expect(gitignore).toMatch(/^\.env$/m);

    // A local `.env` may exist on a developer machine, but it must be ignored.
    const status = run('git', ['status', '--porcelain', '--untracked-files=no']);
    if (status.status === 0) {
      expect(status.stdout).not.toMatch(/^\s*[AM].*\s\.env$/m);
      expect(status.stdout).not.toContain('apps/web/.env.local');
    }

    expect(repoRoot.length).toBeGreaterThan(0);
  });

  it('P1-REP-004 formatting and P1-REP-005 lint configuration exist and are enforced', () => {
    expect(exists('.editorconfig')).toBe(true);
    expect(exists('.prettierrc.json')).toBe(true);
    expect(exists('.prettierignore')).toBe(true);
    expect(exists('eslint.config.mjs')).toBe(true);

    const editorConfig = readFile('.editorconfig');
    expect(editorConfig).toContain('indent_style = space');
    expect(editorConfig).toContain('end_of_line = lf');

    const eslint = readFile('eslint.config.mjs');
    expect(eslint).toContain('no-console');
    // Prettier runs last so formatting rules never fight lint rules.
    expect(eslint).toContain('prettierConfig');
    expect(eslint).toContain("from 'eslint-config-prettier'");
    expect(eslint).toContain('typescript-eslint');

    const prettierConfig = readJson('.prettierrc.json');
    expect(prettierConfig).toMatchObject({ singleQuote: true, printWidth: expect.any(Number) });
  });
});
