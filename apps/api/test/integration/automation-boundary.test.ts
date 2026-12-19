import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_ERROR_CODES } from '@saas/contracts';
import { createAuthHarness, type AuthHarness } from '../helpers/auth-harness';

/**
 * The Activepieces boundary (catalogue section O, APB-231 … APB-240).
 *
 * Phase 4 may not touch the Activepieces deployment: no writes into its database, no
 * administrative credential in the browser, no project provisioning, no licence assumptions.
 * Those are easy to promise in a document and easy to break in a later commit, so they are
 * asserted here against the files and the live schemas rather than described.
 *
 * Two kinds of evidence are used:
 *  - **the live SaaS database**, asked what tables exist, so "the SaaS schema holds no
 *    Activepieces table" is a measurement rather than a claim;
 *  - **a scan of the source tree**, which fails with the offending file and line, so the test
 *    that catches a future Activepieces client names where it was added.
 *
 * The scans are deliberately narrow. They look for the shapes that would do damage — a second
 * database connection, an Activepieces API call, an `AP_*` variable read by the SaaS or the web
 * app, a vendored copy of its source — and not for the word "Activepieces", which appears
 * legitimately in comments, provider names and UI copy that says the opposite.
 */

const REPO_ROOT = resolve(process.cwd(), '../..');

/** The tables whose presence in the SaaS database would mean the two systems were merged. */
const ACTIVEPIECES_TABLES = [
  'app_connection',
  'api_key',
  'file',
  'flag',
  'flow',
  'flow_run',
  'flow_version',
  'piece_metadata',
  'platform',
  'project',
  'project_member',
  'store_entry',
  'user_identity',
] as const;

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

/** Every TypeScript source file under a directory, excluding dependencies and build output. */
function sourceFiles(directory: string, extensions: readonly string[]): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      if (
        entry === 'node_modules' ||
        entry === '.next' ||
        entry === 'dist' ||
        entry === 'coverage'
      ) {
        continue;
      }
      const path = join(current, entry);
      const stats = statSync(path);
      if (stats.isDirectory()) {
        walk(path);
      } else if (extensions.some((extension) => entry.endsWith(extension))) {
        found.push(path);
      }
    }
  };
  walk(directory);
  return found;
}

/** Lines of the given files whose text matches a pattern. */
function scan(paths: readonly string[], pattern: RegExp): Finding[] {
  const findings: Finding[] = [];
  for (const path of paths) {
    const lines = readFileSync(path, 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      // A match on a comment is not a finding; the scans below are about code and SQL.
      if (/^\s*(\*|\/\/)/u.test(line)) {
        continue;
      }
      const match = pattern.exec(line);
      if (match !== null) {
        findings.push({
          // Normalised because this suite must report the same path on Windows and Linux.
          file: relative(REPO_ROOT, path).replaceAll('\\', '/'),
          line: index + 1,
          text: line.trim(),
        });
      }
    }
  }
  return findings;
}

function describeFindings(findings: readonly Finding[]): string {
  return findings
    .map((finding) => `${finding.file}:${String(finding.line)} ${finding.text}`)
    .join('\n');
}

let harness: AuthHarness;
let apiSources: string[];
let webSources: string[];
let contractSources: string[];

beforeAll(async () => {
  harness = await createAuthHarness();
  apiSources = sourceFiles(join(REPO_ROOT, 'apps/api/src'), ['.ts']);
  webSources = sourceFiles(join(REPO_ROOT, 'apps/web'), ['.ts', '.tsx']);
  contractSources = sourceFiles(join(REPO_ROOT, 'packages/contracts/src'), ['.ts']);
}, 180_000);

afterAll(async () => {
  await harness.close();
});

describe('Activepieces boundary (APB-231, APB-232, APB-233, APB-234, APB-235)', () => {
  it('APB-231/P5-185 the SaaS schema holds no Activepieces table and the API opens one database', async () => {
    const tables = await harness.sql<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'public'",
      [],
      null,
    );
    const present = tables.map((row) => row.table_name);
    const shared = present.filter((name) =>
      (ACTIVEPIECES_TABLES as readonly string[]).includes(name),
    );

    expect(
      shared,
      `the SaaS database shares tables with Activepieces (${shared.join(', ')}); the schema is ${present.join(', ')}`,
    ).toEqual([]);

    // The SaaS code opens exactly one database, from exactly one variable. A second URL is
    // how a "temporary" query into the Activepieces database begins.
    const secondDatabase = scan(apiSources, /(AP|ACTIVEPIECES)_(DATABASE|DB|PG)_?\w*\s*[=:]/iu);
    expect(secondDatabase, describeFindings(secondDatabase)).toEqual([]);

    const databaseUrlReads = scan(apiSources, /process\.env\.(DATABASE_URL|AP_\w*DATABASE\w*)/u);
    for (const finding of databaseUrlReads) {
      expect(finding.text).toContain('DATABASE_URL');
    }

    // And the binding contract the tenancy slice writes cannot name a project.
    const bindings = await harness.sql<{ state: string; external_project_ref: string | null }>(
      'select state, external_project_ref from automation_environment_bindings',
      [],
      null,
    );
    for (const binding of bindings) {
      expect(['unassigned', 'not_provisioned']).toContain(binding.state);
      expect(binding.external_project_ref).toBeNull();
    }
  });

  it('APB-232/P5-177 no Activepieces administrative credential is reachable from the browser', () => {
    // The web app must not read any AP_* variable, and must not read a non-public secret at
    // all: Next.js only exposes NEXT_PUBLIC_* to the browser, so a server-only name here is a
    // sign that someone believed it reached the client.
    //
    // Phase 5's refusal codes share the `ACTIVEPIECES_` prefix with the deployment's variable names,
    // yet they are public contract: the API returns them to browsers, so they legitimately appear in
    // web code. They are excluded by exact membership in the closed catalogue, not by loosening the
    // pattern — any other `AP_*`/`ACTIVEPIECES_*` token in web code still fails this test.
    const apVariablesInWeb = scan(webSources, /\b(AP|ACTIVEPIECES)_[A-Z_]+\b/u).filter(
      (finding) => !API_ERROR_CODES.some((code) => finding.text.includes(code)),
    );
    expect(apVariablesInWeb, describeFindings(apVariablesInWeb)).toEqual([]);

    const apiKeyInWeb = scan(webSources, /\b(x-api-key|apiKey|api_key)\b/iu);
    expect(apiKeyInWeb, describeFindings(apiKeyInWeb)).toEqual([]);

    // A bearer token in the browser would be a session secret, never a platform credential.
    const adminTokens = scan(webSources, /(worker[_ ]?token|admin[_ ]?token|AP_WORKER_TOKEN)/iu);
    expect(adminTokens, describeFindings(adminTokens)).toEqual([]);

    // What the web app does know is the API base URL and nothing else that is secret.
    const publicVariables = scan(webSources, /process\.env\.(NEXT_PUBLIC_\w+|\w+)/u).filter(
      (finding) => !finding.text.includes('NEXT_PUBLIC_'),
    );
    const serverOnlyAllowed = publicVariables.filter(
      (finding) => !/\bNODE_ENV\b/u.test(finding.text),
    );
    expect(serverOnlyAllowed, describeFindings(serverOnlyAllowed)).toEqual([]);
  });

  it('APB-233/P5-175 no Activepieces API call or project creation exists in Phase 4 code', () => {
    const everything = [...apiSources, ...contractSources, ...webSources];

    // An Activepieces API call has to name a path or a base URL. Neither exists in Phase 4.
    const apiCalls = scan(
      everything,
      /(projects?\/[a-z-]+|api\/v\d+\/(projects|flows|runs|pieces)|activepieces\.[a-z]+\/api)/iu,
    );
    expect(apiCalls, describeFindings(apiCalls)).toEqual([]);

    const baseUrls = scan(
      everything,
      /(AP_BASE_URL|ACTIVEPIECES_URL|ap\.internal|api\.activepieces)/iu,
    );
    expect(baseUrls, describeFindings(baseUrls)).toEqual([]);

    // Provisioning would need a call that creates a project; there is none, and the only
    // provider-aware constant in the code is the read-only provider name.
    const providerConstants = scan(everything, /AUTOMATION_PROVIDER\s*=\s*'([a-z]+)'/u);
    expect(providerConstants.map((finding) => finding.file)).toEqual([
      'apps/api/src/tenancy/automation-binding.ts',
    ]);
  });

  it('APB-234 no cross-project or platform API key is read anywhere in Phase 4', () => {
    // A cross-project key is the Platform/Enterprise capability the owner has not been
    // granted. No Phase 4 code may read one, and no configuration may offer one.
    const everything = [...apiSources, ...contractSources, ...webSources];
    const crossProject = scan(everything, /(cross[-_ ]project|PLATFORM_KEY|platform_api_key)/iu);
    expect(crossProject, describeFindings(crossProject)).toEqual([]);

    // Nor may the environment surface one: the SaaS configuration is parsed from a known set
    // of variables, and no Activepieces platform key is among them.
    const config = readFileSync(join(REPO_ROOT, 'apps/api/src/config/parse-env.ts'), 'utf8');
    expect(config).not.toMatch(/ACTIVEPIECES_PLATFORM|AP_PLATFORM_KEY/iu);
  });

  it('APB-235 no Activepieces source is vendored, and the deployment uses the published image', () => {
    // Vendoring the product (or its Enterprise code) is how a distribution acquires licence
    // obligations it did not intend. The repository may reference the image and test it; it
    // must not contain its source.
    for (const directory of ['apps', 'packages']) {
      const entries = readdirSync(join(REPO_ROOT, directory));
      expect(
        entries.filter((entry) => /activepieces|^ee$/iu.test(entry)),
        `${directory}/ contains an Activepieces or ee source tree`,
      ).toEqual([]);
    }

    const compose = readFileSync(join(REPO_ROOT, 'infra/activepieces/compose.yaml'), 'utf8');
    const images = [
      ...compose.matchAll(/image:\s*(ghcr\.io\/activepieces\/activepieces:\S+)/gu),
    ].map((match) => match[1]);
    expect(images).toEqual([
      'ghcr.io/activepieces/activepieces:0.95.0',
      'ghcr.io/activepieces/activepieces:0.95.0',
    ]);
    // No build context for the Activepieces services: the image is consumed, never built from
    // vendored sources.
    expect(compose).not.toMatch(/build:\s*\n\s*context:.*activepieces/iu);
  });

  it('APB-239 the Activepieces version stays pinned at 0.95.0 across both services', () => {
    const compose = readFileSync(join(REPO_ROOT, 'infra/activepieces/compose.yaml'), 'utf8');
    const tags = [...compose.matchAll(/activepieces\/activepieces:(\S+)/gu)].map(
      (match) => match[1],
    );

    expect(tags.length).toBeGreaterThanOrEqual(2);
    for (const tag of tags) {
      expect(tag, 'an Activepieces image is floating rather than pinned').toBe('0.95.0');
    }

    // The Phase 2 and Phase 3 suites still exist and still target that deployment. They are
    // executed separately (`pnpm ap:test`) because they restart its containers; the run
    // recorded in the Phase 4 report is the evidence for this case, and this assertion is the
    // guard that keeps the suites and the pin from being quietly removed.
    const suite = readFileSync(join(REPO_ROOT, 'tests/vitest.activepieces.config.ts'), 'utf8');
    for (const directory of ['tests/activepieces', 'tests/execution', 'tests/workers']) {
      expect(suite).toContain(directory);
      expect(readdirSync(join(REPO_ROOT, directory)).length).toBeGreaterThan(0);
    }
  });

  it('APB-240 the handover says provisioning belongs to the adapter phase', () => {
    const report = readFileSync(
      join(REPO_ROOT, 'docs/phase-4/phase-4-completion-report.md'),
      'utf8',
    );

    // The report must say, in the handover and in the status, that provisioning is not done
    // and that Phase 5 has not started. The wording is checked rather than assumed because
    // this is the claim a reader is most likely to take on trust. Markdown emphasis is
    // stripped first, since `**not been started**` is still the statement but is not the
    // literal string a naive search would look for.
    const prose = report.replaceAll('*', '').replaceAll('`', '').replace(/\s+/gu, ' ');
    expect(prose).toMatch(/no phase 5 work has started|phase 5 has not been started/iu);
    expect(prose).toMatch(/no project provisioning/iu);
    expect(prose).toMatch(/unassigned/iu);
  });
});
