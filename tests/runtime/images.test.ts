import { describe, expect, it } from 'vitest';
import { readFile, run } from '../repo/helpers';

/**
 * Container image checks (P1-INF-009, P1-INF-010, P1-INF-011, P1-INF-013).
 *
 * Building the images takes several minutes on a cold machine, so these asserts
 * are grouped: build once, then verify the properties that matter for Phase 1 —
 * a non-root user, no environment file inside the image, a real health check,
 * and that the built artifacts actually serve traffic.
 */
const API_IMAGE = 'saas-api:phase1-verify';
const WEB_IMAGE = 'saas-web:phase1-verify';

/** Polls a URL until it answers with the expected status, or the deadline passes. */
async function waitForStatus(
  url: string,
  expected: number,
  timeoutMs = 90_000,
): Promise<{ status: number; headers: Headers; body: string }> {
  const deadline = Date.now() + timeoutMs;
  let last = { status: 0, headers: new Headers(), body: '' };

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      const body = await response.text();
      last = { status: response.status, headers: response.headers, body };
      if (response.status === expected) {
        return last;
      }
    } catch {
      // Not listening yet (or already gone): retry until the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }

  return last;
}

function startContainer(name: string, image: string, args: readonly string[]): void {
  run('docker', ['rm', '-f', name], { timeoutMs: 60_000 });
  const started = run('docker', ['run', '-d', '--name', name, ...args, image], {
    timeoutMs: 180_000,
  });
  expect(started.status, `could not start ${name}: ${started.stderr}`).toBe(0);
}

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

  it('P1-INF-013 the built API image serves liveness and the web image serves its page', async () => {
    const apiPort = 4400 + (process.pid % 90);
    const webPort = apiPort + 100;
    const apiName = 'saas-api-smoke';
    const webName = 'saas-web-smoke';

    // The image entrypoint is what staging runs, so prove it boots and answers
    // rather than only that it was built. `NODE_ENV=test` keeps the local,
    // non-TLS connection URLs valid, and bucket auto-creation is switched off
    // because that development convenience verifies the bucket at boot — with no
    // route to the host's services it would fail closed, which is correct
    // behaviour but would make this case about the host network, not the image.
    // Readiness is deliberately not asserted here for the same reason.
    startContainer(apiName, API_IMAGE, [
      '--env-file',
      '.env',
      '-e',
      'NODE_ENV=test',
      '-e',
      'API_PORT=3001',
      '-e',
      'STORAGE_AUTO_CREATE_BUCKET=false',
      '-p',
      `127.0.0.1:${apiPort}:3001`,
    ]);
    startContainer(webName, WEB_IMAGE, ['-p', `127.0.0.1:${webPort}:3000`]);

    try {
      const live = await waitForStatus(`http://127.0.0.1:${apiPort}/api/v1/health/live`, 200);
      expect(live.status, `liveness did not answer: ${live.body}`).toBe(200);
      expect(live.body).toContain('"status":"ok"');
      expect(live.headers.get('x-request-id')).toBeTruthy();
      expect(live.headers.get('x-content-type-options')).toBe('nosniff');

      // The route prefix is applied by the real server, not only in tests.
      const missing = await waitForStatus(`http://127.0.0.1:${apiPort}/api/v1/nope`, 404);
      expect(missing.status).toBe(404);

      const page = await waitForStatus(`http://127.0.0.1:${webPort}/`, 200);
      expect(page.status, `web root did not answer: ${page.body.slice(0, 400)}`).toBe(200);
      expect(page.body).toContain('<!DOCTYPE html>');

      const notFound = await waitForStatus(`http://127.0.0.1:${webPort}/does-not-exist`, 404);
      expect(notFound.status).toBe(404);
    } finally {
      for (const name of [apiName, webName]) {
        run('docker', ['logs', '--tail', '20', name], { timeoutMs: 60_000 });
        run('docker', ['rm', '-f', name], { timeoutMs: 120_000 });
      }
    }
  }, 600_000);
});
