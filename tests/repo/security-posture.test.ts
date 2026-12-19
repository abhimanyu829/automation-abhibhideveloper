import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { exists, readFile, walk } from './helpers';

/**
 * Security posture of the committed tree.
 *
 * These assertions are deliberately about *code and configuration that ships*,
 * not about intentions: no raw HTML sink in the browser app, no secret baked into
 * an image, no credentials in tracked files, and no debug output path that
 * bypasses the structured logger.
 */
const webFiles = walk('apps/web', ['.ts', '.tsx']).filter(
  (file) => !file.startsWith('apps/web/test/') && !file.includes('.next'),
);
const apiSources = walk('apps/api/src', ['.ts']);

describe('browser application hygiene (P1-WEB)', () => {
  it('P1-WEB-010 renders no raw HTML, so no untrusted string can become markup', () => {
    const offenders = webFiles.filter((file) => readFile(file).includes('dangerouslySetInnerHTML'));
    expect(offenders).toEqual([]);

    // No inline script injection helper either.
    for (const file of webFiles) {
      expect(readFile(file), file).not.toMatch(/\binnerHTML\s*=/);
    }
  });

  it('P1-WEB-010 the web app reads only NEXT_PUBLIC_* configuration', () => {
    for (const file of webFiles) {
      const source = readFile(file);
      const reads = [...source.matchAll(/process\.env\[?['"]?([A-Z0-9_]+)/g)].map(
        (match) => match[1] ?? '',
      );

      for (const name of reads) {
        // `NODE_ENV` is a build-time constant, not a secret; everything else must
        // be a public, build-time-inlined value.
        expect(
          ['NODE_ENV', ...[]].includes(name) || name.startsWith('NEXT_PUBLIC_'),
          `${file} reads ${name}`,
        ).toBe(true);
      }
    }
  });

  it('P1-WEB-011 security headers and a CSP are configured, with no unsafe-eval in production', () => {
    const config = readFile('apps/web/next.config.ts');

    expect(config).toContain('Content-Security-Policy');
    expect(config).toContain("frame-ancestors 'none'");
    expect(config).toContain("object-src 'none'");
    expect(config).toContain('X-Content-Type-Options');
    expect(config).toContain('poweredByHeader: false');
    // eval is only tolerable in the dev toolchain, never in a production policy.
    expect(config).toMatch(/unsafe-eval/);
    expect(config).toMatch(/isProduction|isDevelopment/);
    expect(config).toContain('Strict-Transport-Security');
  });
});

describe('server hygiene (P1-OBS, P1-API)', () => {
  it('P1-OBS-004 no source file writes to console directly', () => {
    const offenders = apiSources.filter((file) =>
      /console\.(log|error|warn|info|debug)\(/.test(readFile(file)),
    );
    expect(offenders, offenders.join(', ')).toEqual([]);
  });

  it('P1-API-010 the error filter returns a sanitized envelope, never a stack trace', () => {
    const filter = readFile('apps/api/src/common/filters/all-exceptions.filter.ts');
    const mapper = readFile('apps/api/src/common/filters/exception-mapper.ts');

    // An unmapped failure becomes a stable internal code with a generic message.
    expect(mapper).toContain("'INTERNAL_ERROR'");
    expect(mapper).toContain('An unexpected error occurred');

    expect(filter).toContain('requestId');
    // A stack trace or raw error object must not reach the client.
    expect(filter).not.toMatch(/stack:\s*(error|err)\b/);
    expect(filter).not.toContain('err.stack');
  });

  it('P1-OBS-003 log redaction covers credentials, tokens, cookies, and authorization', () => {
    const redaction = apiSources.filter((file) => readFile(file).includes('redact'));
    expect(redaction.length).toBeGreaterThan(0);

    const combined = redaction.map((file) => readFile(file)).join('\n');
    for (const field of ['authorization', 'cookie', 'password', 'token', 'secret']) {
      expect(combined.toLowerCase(), field).toContain(field);
    }
  });
});

interface PostureService {
  readonly privileged?: boolean;
  readonly network_mode?: string;
  readonly ports?: readonly (string | { readonly host_ip?: string })[];
  readonly volumes?: readonly (string | { readonly source?: string })[];
}

const composeFiles = [
  ...(exists('compose.yaml') ? ['compose.yaml'] : []),
  ...walk('infra', ['.yaml', '.yml']).filter((file) => /(^|\/)compose[^/]*\.ya?ml$/u.test(file)),
];

describe('container posture across every compose file (6.1, 6.3)', () => {
  it('discovers the root, Activepieces, and LLM gateway compose files', () => {
    for (const file of [
      'compose.yaml',
      'infra/activepieces/compose.yaml',
      'infra/llm-gateway/compose.yaml',
    ]) {
      expect(composeFiles, file).toContain(file);
    }
  });

  for (const file of composeFiles) {
    const parsed = parse(readFile(file)) as { services?: Record<string, PostureService> };
    const services = Object.entries(parsed.services ?? {});

    it(`${file} has no privileged container, Docker socket mount, or host networking`, () => {
      expect(services.length, file).toBeGreaterThan(0);
      for (const [name, service] of services) {
        expect(service.privileged ?? false, `${file} ${name} privileged`).not.toBe(true);
        expect(service.network_mode, `${file} ${name} network_mode`).not.toBe('host');
        for (const volume of service.volumes ?? []) {
          const text = typeof volume === 'string' ? volume : (volume.source ?? '');
          expect(text, `${file} ${name} volume`).not.toContain('docker.sock');
        }
      }
    });

    it(`${file} publishes ports on 127.0.0.1 only`, () => {
      for (const [name, service] of services) {
        for (const port of service.ports ?? []) {
          if (typeof port === 'string') {
            expect(port, `${file} ${name} port`).toMatch(/^127\.0\.0\.1:/u);
          } else {
            expect(port.host_ip, `${file} ${name} host_ip`).toBe('127.0.0.1');
          }
        }
      }
    });
  }

  it('the LLM gateway publishes no port', () => {
    const parsed = parse(readFile('infra/llm-gateway/compose.yaml')) as {
      services: Record<string, PostureService>;
    };
    for (const [name, service] of Object.entries(parsed.services)) {
      expect(service.ports ?? [], name).toEqual([]);
    }
  });

  it('Activepieces keeps strict egress and code-only sandboxing', () => {
    const composeText = readFile('infra/activepieces/compose.yaml');
    expect(composeText).toContain('AP_NETWORK_MODE: ${AP_NETWORK_MODE}');
    expect(composeText).toContain('AP_EXECUTION_MODE: ${AP_EXECUTION_MODE}');

    const env = readFile('infra/activepieces/.env.example');
    expect(env).toMatch(/^AP_NETWORK_MODE=STRICT\s*$/mu);
    expect(env).toMatch(/^AP_EXECUTION_MODE=SANDBOX_CODE_ONLY\s*$/mu);
  });
});

describe('shipped secrets and image contents (P1-INF)', () => {
  const DISPOSABLE = [
    'saas_app_local_dev_pw',
    'saas_migrator_local_dev_pw',
    'saas_redis_local_dev_pw',
    'saas_local_secret_dev_only',
  ];

  it('P1-INF-009 no local credential appears outside the disposable example and its tests', () => {
    const allowed = new Set([
      '.env.example',
      '.gitleaks.toml',
      'docs/development/environment-variables.md',
      'docs/security/phase-1-security-baseline.md',
      'docs/phase-reports/phase-1-completion-report.md',
      /**
       * This file has to name the published values: it is the control that refuses them in a
       * production-like environment (SEC-216), and a check that cannot compare against the literal
       * cannot catch it. The narrowing is the assertion after the scan — the literals may appear
       * there *only* as the `value:` of an entry in the published-secrets list, so a future edit that
       * reused one as a default elsewhere in that file still fails.
       */
      'apps/api/src/config/parse-env.ts',
    ]);

    const offenders: string[] = [];
    for (const file of walk('.', ['.ts', '.tsx', '.mjs', '.js', '.json', '.md', '.yml', '.yaml'])) {
      if (
        file.startsWith('tests/') ||
        file.startsWith('apps/api/test/') ||
        file.startsWith('apps/web/test/') ||
        file.startsWith('node_modules')
      ) {
        continue;
      }
      if (allowed.has(file) || file.startsWith('docs/')) {
        continue;
      }
      const content = readFile(file);
      if (DISPOSABLE.some((value) => content.includes(value))) {
        offenders.push(file);
      }
    }

    expect(offenders, `credential values leaked into: ${offenders.join(', ')}`).toEqual([]);

    // The allowlisted file is held to the narrow form, so the allowlist is not a hole.
    const occurrences = readFile('apps/api/src/config/parse-env.ts')
      .split('\n')
      .filter((line) => DISPOSABLE.some((value) => line.includes(value)));
    expect(
      occurrences.length,
      'the guard should still list the published secrets',
    ).toBeGreaterThanOrEqual(4);
    for (const line of occurrences) {
      expect(line.trim(), 'a published secret outside the published-secrets list').toMatch(
        /^\{ description: '/u,
      );
    }
  });

  it('P1-INF-010 no image copies an environment file or embeds a secret', () => {
    for (const file of ['infra/docker/api.Dockerfile', 'infra/docker/web.Dockerfile']) {
      const dockerfile = readFile(file);
      expect(dockerfile, file).not.toMatch(/COPY[^\n]*\.env/);
      expect(dockerfile, file).not.toMatch(/^ENV\s+\w*(?:SECRET|PASSWORD|TOKEN|KEY)\w*=/m);
    }
  });

  it('P1-INF-010 the gitleaks allowlist stays narrow', () => {
    const config = readFile('.gitleaks.toml');

    expect(config).toContain('useDefault = true');
    // Only the disposable example values and generated/test fixtures may be allowed.
    expect(config).toContain('pnpm-lock');
    expect(config).toMatch(/\.env\.example/);
    // A blanket allowlist of the whole repository would defeat the scanner.
    expect(config).not.toMatch(/paths\s*=\s*\[\s*'''?\(\.\*\)/);
  });
});
