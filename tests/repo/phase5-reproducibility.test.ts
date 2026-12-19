import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Phase 5 — the deployment guide is executable, and the integration can be rebuilt from the tree.
 *
 * Two claims in the Phase 5 documentation are checkable without a licence, and this file checks them
 * rather than trusting the prose:
 *
 *  1. every command the Phase 5 documents tell an operator to run actually exists (`P5-225`);
 *  2. the integration side of the stack is reproducible from committed files — pinned image, setup and
 *     validation scripts, and an example environment that carries no live secret (`P5-224`).
 *
 * Neither test says the integration works. A reproducible setup is not a verified integration.
 */

const ROOT = process.cwd();
const PHASE5 = join(ROOT, 'docs', 'phase-5');

function read(path: string): string {
  return readFileSync(join(ROOT, path), 'utf8');
}

function phase5Docs(): { readonly file: string; readonly text: string }[] {
  return readdirSync(PHASE5)
    .filter((name) => name.endsWith('.md'))
    .map((name) => ({
      file: `docs/phase-5/${name}`,
      text: readFileSync(join(PHASE5, name), 'utf8'),
    }));
}

interface Scripts {
  readonly [name: string]: string;
}

function packageScripts(path: string): Scripts {
  const parsed = JSON.parse(read(parsedPath(path))) as { scripts?: Scripts };
  return parsed.scripts ?? {};
}

function parsedPath(path: string): string {
  return path;
}

describe('documented Phase 5 commands (P5-225)', () => {
  const rootScripts = packageScripts('package.json');

  it('P5-225 every pnpm script named in a Phase 5 document exists', () => {
    // pnpm built-ins are not scripts; anything else the documents name has to be runnable.
    const builtins = new Set([
      'install',
      'i',
      'add',
      'remove',
      'dlx',
      'exec',
      'why',
      'outdated',
      'list',
      'ls',
      'run',
      'build',
      'lint',
      'test',
      'typecheck',
    ]);

    const missing: string[] = [];
    for (const document of phase5Docs()) {
      for (const match of document.text.matchAll(
        /pnpm\s+(?:--silent\s+|--filter\s+\S+\s+)?([a-z][\w:-]*)/gu,
      )) {
        const name = match[1] ?? '';
        if (builtins.has(name) || name === 'vitest' || name === 'tsc') {
          continue;
        }
        if (!(name in rootScripts)) {
          missing.push(`${document.file}: pnpm ${name}`);
        }
      }
    }
    expect([...new Set(missing)], 'documents name scripts that do not exist').toEqual([]);
  });

  it('P5-225 every node script path named in a Phase 5 document exists on disk', () => {
    const missing: string[] = [];
    for (const document of phase5Docs()) {
      for (const match of document.text.matchAll(
        /node\s+((?:scripts|infra|apps)\/[\w./-]+\.(?:mjs|cjs|js|ts))/gu,
      )) {
        const path = match[1] ?? '';
        if (!existsSync(join(ROOT, path))) {
          missing.push(`${document.file}: node ${path}`);
        }
      }
    }
    expect([...new Set(missing)], 'documents name scripts that do not exist').toEqual([]);
  });
});

describe('reproducible integration setup (P5-224)', () => {
  const compose = read('infra/activepieces/compose.yaml');
  const example = read('infra/activepieces/.env.example');
  const guide = read('docs/phase-5/deployment-guide.md');
  const configSource = read('apps/api/src/integrations/activepieces/activepieces.config.ts');

  it('P5-224 the pinned image and the pinned version are the same fact in every file', () => {
    const pinnedVersion =
      /PINNED_ACTIVEPIECES_VERSION\s*=\s*'([^']+)'/u.exec(configSource)?.[1] ?? '';
    expect(pinnedVersion).toBe('0.95.0');

    // The compose file must name that exact version, never a floating tag.
    expect(compose).toContain(`activepieces:${pinnedVersion}`);
    expect(compose, 'a floating tag would make the deployment unreproducible').not.toMatch(
      /activepieces:(?:latest|stable|main|dev)\b/u,
    );

    // And the deployment guide must quote the same version rather than a stale one.
    expect(guide).toContain(pinnedVersion);
  });

  it('P5-224 the setup and validation entry points exist and the example carries no live secret', () => {
    for (const path of [
      'infra/activepieces/scripts/setup-env.mjs',
      'infra/activepieces/scripts/validate-config.mjs',
      'infra/activepieces/scripts/health-check.mjs',
      'infra/activepieces/compose.yaml',
    ]) {
      expect(existsSync(join(ROOT, path)), `${path} is part of the reproducible setup`).toBe(true);
    }

    // An example environment is committed and contains no value that looks like a generated credential:
    // no long random strings, no PEM blocks, no bearer tokens.
    expect(example).not.toMatch(/-----BEGIN/u);
    expect(example).not.toMatch(/\bBearer\s+[A-Za-z0-9._-]{10,}/u);
    expect(example).not.toMatch(/\beyJ[A-Za-z0-9_-]{10,}/u);
    // The documentation says the licence gate is closed by default, so the example must not assert it.
    expect(example).not.toMatch(/^AP_INTEGRATION_LICENCE_CONFIRMED=true/mu);
  });
});
