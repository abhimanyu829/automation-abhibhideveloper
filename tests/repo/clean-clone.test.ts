import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFile, repoRoot, run } from './helpers';

/**
 * P1-DOC-003: the documented setup must work from a clean checkout.
 *
 * The working tree cannot prove that on its own — it already contains
 * `node_modules`, a `.env`, and build output. This test reconstructs the set of
 * files a fresh clone would receive (everything Git would deliver: tracked files
 * plus untracked-but-not-ignored files), copies them to a temporary directory,
 * and runs the documented first steps there. Anything the repository forgets to
 * commit surfaces here as a failure instead of as a broken onboarding.
 */
const TEMP_PREFIX = 'saas-clean-clone-';

function shippableFiles(): string[] {
  const result = run('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  if (result.status !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr}`);
  }
  return result.stdout
    .split('\u0000')
    .filter((file) => file !== '')
    .filter((file) => !file.startsWith('node_modules/'));
}

function copyTree(files: readonly string[], destination: string): void {
  for (const file of files) {
    const source = path.join(repoRoot, file);
    const target = path.join(destination, file);
    if (!fs.existsSync(source)) {
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
}

describe('clean-clone reproducibility (P1-DOC-003)', () => {
  it('P1-DOC-003 the documented setup works from a clean checkout', () => {
    const files = shippableFiles();
    // Sanity: the copy has to contain the actual project, not an empty list.
    expect(files.length).toBeGreaterThan(80);
    expect(files).toContain('package.json');
    expect(files).toContain('pnpm-lock.yaml');
    expect(files).toContain('.env.example');
    expect(files).toContain('infra/scripts/setup-env.mjs');

    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
    try {
      copyTree(files, workspace);

      // A fresh checkout must not contain developer-local state.
      expect(fs.existsSync(path.join(workspace, '.env'))).toBe(false);
      expect(fs.existsSync(path.join(workspace, 'node_modules'))).toBe(false);
      expect(fs.existsSync(path.join(workspace, 'apps/web/.env.local'))).toBe(false);

      // 1. Deterministic dependency installation, exactly as documented.
      const install = run('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], {
        cwd: workspace,
        timeoutMs: 600_000,
      });
      expect(install.status, `${install.stdout}\n${install.stderr}`).toBe(0);

      // 2. The documented environment bootstrap creates the local files.
      const setup = run('pnpm', ['setup:env'], { cwd: workspace, timeoutMs: 120_000 });
      expect(setup.status, `${setup.stdout}\n${setup.stderr}`).toBe(0);

      for (const created of ['.env', 'apps/web/.env.local']) {
        const file = path.join(workspace, created);
        expect(fs.existsSync(file), `${created} was not created by pnpm setup:env`).toBe(true);
        // Templates only: the generated files must carry the disposable local
        // values, never a real credential.
        const generated = fs.readFileSync(file, 'utf8');
        expect(generated, created).not.toMatch(/AKIA[0-9A-Z]{16}/);
        expect(generated, created).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
      }

      // 3. The bootstrap is idempotent: a second run must not overwrite local
      // overrides (a developer may have edited the file).
      fs.writeFileSync(path.join(workspace, '.env'), 'ENVIRONMENT_MARKER=kept\n');
      const rerun = run('pnpm', ['setup:env'], { cwd: workspace, timeoutMs: 120_000 });
      expect(rerun.status, `${rerun.stdout}\n${rerun.stderr}`).toBe(0);
      expect(fs.readFileSync(path.join(workspace, '.env'), 'utf8')).toContain(
        'ENVIRONMENT_MARKER=kept',
      );

      // 4. The pinned toolchain is present in the copy, so the documented
      // commands cannot silently fall back to a different Node or pnpm.
      const copiedManifest = JSON.parse(
        fs.readFileSync(path.join(workspace, 'package.json'), 'utf8'),
      ) as { packageManager?: string; scripts?: Record<string, string> };
      expect(copiedManifest.packageManager).toBe('pnpm@11.7.0');
      expect(fs.readFileSync(path.join(workspace, '.node-version'), 'utf8').trim()).toBe('24.22.0');
      // README documents the same entry points the copy exposes.
      const readme = readFile('README.md');
      expect(readme).toContain('pnpm install');
      for (const script of ['setup:env', 'infra:up', 'check']) {
        expect(readme, script).toContain(`pnpm ${script}`);
        expect(copiedManifest.scripts?.[script], script).toBeTypeOf('string');
      }
    } finally {
      try {
        fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (error) {
        // Leaving a temporary directory behind is not a test failure, but it is
        // worth knowing about.
        process.stderr.write(`warning: could not remove ${workspace}: ${String(error)}\n`);
      }
    }
  }, 900_000);
});
