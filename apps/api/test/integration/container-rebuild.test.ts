import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The documented container rebuild (`OPS-230`).
 *
 * `infra/scripts/verify-api-image.mjs` does the work: it builds the image from
 * `infra/docker/api.Dockerfile` when needed, proves the image bakes in no credential and no
 * `.env` file, starts it against the real compose stack with configuration supplied at run time,
 * and polls the readiness probe until it answers 200.
 *
 * The image is built through a dedicated `docker-container` buildx builder because the default
 * BuildKit instance on this host cannot commit the pnpm symlink layer. That is an environment
 * property, not a change to the documented configuration.
 *
 * A first run on a machine with no cached image takes several minutes; subsequent runs reuse the
 * layer cache and take well under a minute.
 */

const REPO_ROOT = resolve(process.cwd(), '../..');
const SCRIPT = resolve(REPO_ROOT, 'infra/scripts/verify-api-image.mjs');
const IMAGE = 'saas-api:ops230';

function imageExists(): boolean {
  try {
    execFileSync('docker', ['image', 'inspect', IMAGE], { stdio: 'pipe', timeout: 60_000 });
    return true;
  } catch {
    return false;
  }
}

interface Run {
  readonly status: number;
  readonly output: string;
}

function verify(args: readonly string[]): Run {
  try {
    const output = execFileSync('node', [SCRIPT, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 900_000,
      stdio: 'pipe',
    });
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return {
      status: failure.status ?? 1,
      output: `${failure.stdout ?? ''}${failure.stderr ?? ''}`,
    };
  }
}

describe('container rebuild from documented configuration (OPS-230)', () => {
  it(
    'OPS-230 the documented image builds, carries no credential and boots ready',
    () => {
      // Build only when the image is absent, so a warm tree pays for the boot alone.
      const result = imageExists() ? verify(['--skip-build']) : verify([]);

      expect(result.status, result.output).toBe(0);
      // The image is credential-free: nothing secret and no .env in its configuration or tree.
      expect(result.output).toMatch(/Image environment: \d+ entries, none of them a credential/u);
      expect(result.output).toContain('Image tree: no .env file is present.');
      // And the container genuinely served its readiness probe.
      expect(result.output).toContain('Container booted and answered its readiness probe.');
      expect(result.output).toContain('/api/v1/health/ready -> 200');
      expect(result.output).toMatch(/"status":"ready"/u);
      expect(result.output).toContain('OPS-230 verified');
    },
    900_000,
  );
});
