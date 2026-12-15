import { describe, expect, it } from 'vitest';
import { readFile, run } from '../repo/helpers';

/**
 * Container image checks (P1-INF-009, P1-INF-010, P1-INF-011).
 *
 * Building the images takes several minutes on a cold machine, so these asserts
 * are grouped: build once, then verify the properties that matter for Phase 1 —
 * a non-root user, no environment file inside the image, and a real health check.
 */
const API_IMAGE = 'saas-api:phase1-verify';
const WEB_IMAGE = 'saas-web:phase1-verify';

function buildImage(file: string, tag: string, extraArgs: readonly string[] = []): void {
  const result = run('docker', ['build', '-f', file, ...extraArgs, '-t', tag, '.'], {
    timeoutMs: 1_800_000,
  });

  expect(result.status, `${file} build failed:\n${result.stderr.slice(-4000)}`).toBe(0);
}

describe('container images (P1-INF)', () => {
  it('P1-INF-010 both images build and run as a non-root user', () => {
    buildImage('infra/docker/api.Dockerfile', API_IMAGE);
    buildImage('infra/docker/web.Dockerfile', WEB_IMAGE, [
      '--build-arg',
      'NEXT_PUBLIC_API_BASE_URL=http://127.0.0.1:3001',
      '--build-arg',
      'NEXT_PUBLIC_APP_ENV=test',
    ]);

    for (const image of [API_IMAGE, WEB_IMAGE]) {
      const uid = run('docker', ['run', '--rm', '--entrypoint', 'id', image, '-u']);
      expect(uid.status, uid.stderr).toBe(0);
      expect(uid.stdout.trim(), `${image} must not run as root`).not.toBe('0');

      const user = run('docker', ['run', '--rm', '--entrypoint', 'id', image, '-un']);
      expect(user.stdout.trim(), image).toBe('node');
    }
  }, 1_800_000);

  it('P1-INF-009 no environment file or credential is present inside the images', () => {
    for (const image of [API_IMAGE, WEB_IMAGE]) {
      // An image contains only one of the workspace app directories, so a missing
      // optional path must not fail the listing; the assertions are on the
      // entries that do exist.
      const listing = run('docker', [
        'run',
        '--rm',
        '--entrypoint',
        'sh',
        image,
        '-c',
        '{ ls -a /app /app/apps/api /app/apps/web 2>/dev/null || true; }',
      ]);

      expect(listing.status, listing.stderr).toBe(0);
      const entries = listing.stdout.split(/\s+/).filter((entry) => entry.length > 0);
      expect(entries, `${image} must not contain .env`).not.toContain('.env');
      expect(entries, `${image} must not contain .env.local`).not.toContain('.env.local');

      // Filenames alone are not the claim: the image must also contain none of
      // the disposable local credential VALUES. Vendor code is skipped because it
      // is third-party source that never holds our credentials, and scanning it
      // would time out on the Next.js image.
      const scan = run(
        'docker',
        [
          'run',
          '--rm',
          '--entrypoint',
          'sh',
          image,
          '-c',
          'grep -rIl --exclude-dir=node_modules -e saas_app_local_dev_pw ' +
            '-e saas_migrator_local_dev_pw -e saas_redis_local_dev_pw ' +
            '-e saas_local_secret_dev_only /app 2>/dev/null || true',
        ],
        { timeoutMs: 180_000 },
      );
      expect(scan.status, scan.stderr).toBe(0);
      expect(scan.stdout.trim(), `${image} must not contain a local credential value`).toBe('');
    }
  }, 600_000);

  it('P1-INF-011 .dockerignore keeps secrets, VCS history, and local artifacts out of the context', () => {
    const ignore = readFile('.dockerignore');
    for (const entry of ['.git', '.env', 'node_modules', 'artifacts', 'docs', 'tests']) {
      expect(ignore, entry).toContain(entry);
    }

    // A build context must not carry a populated local environment file.
    expect(ignore).toMatch(/^\.env$/m);
    expect(ignore).toMatch(/^\.env\.\*$/m);
  });

  it('P1-INF-010 each Dockerfile declares a health check and a pinned base image', () => {
    for (const file of ['infra/docker/api.Dockerfile', 'infra/docker/web.Dockerfile']) {
      const dockerfile = readFile(file);

      expect(dockerfile, file).toContain('HEALTHCHECK');
      expect(dockerfile, file).toContain('USER node');
      expect(dockerfile, file).toMatch(/ARG NODE_IMAGE=node:\d+\.\d+\.\d+-alpine[\d.]*/);
      expect(dockerfile, file).not.toContain('FROM node:latest');
      // Multi-stage: build tooling must not reach the runtime layer.
      expect(dockerfile, file).toMatch(/FROM .* AS build/);
      expect(dockerfile, file).toMatch(/FROM .* AS runtime/);
      // No secret may be baked into an image.
      expect(dockerfile, file).not.toMatch(/COPY\s+\.env/);
      expect(dockerfile, file).not.toMatch(/ENV\s+\w*(SECRET|PASSWORD|TOKEN|KEY)\w*=/i);
    }
  });
});
