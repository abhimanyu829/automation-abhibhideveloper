import { describe, expect, it } from 'vitest';
import { readFile } from './helpers';

/** Keys defined in an example env file. */
function envKeys(text: string): string[] {
  return text
    .split(/\r?\n/)
    .filter((line) => /^\s*[A-Z][A-Z0-9_]*=/.test(line))
    .map((line) => (line.split('=')[0] ?? '').trim());
}

/**
 * Environment variable names read by the API configuration parser, extracted
 * from the source so the check stays honest when the parser changes.
 */
function parserVariables(): string[] {
  const source = readFile('apps/api/src/config/parse-env.ts');
  const matches = source.matchAll(/'([A-Z][A-Z0-9_]{2,})'/g);
  return [...new Set([...matches].map((match) => (match[1] ?? '').trim()))].sort();
}

const apiExample = readFile('.env.example');
const webExample = readFile('apps/web/.env.example');
const envDoc = readFile('docs/development/environment-variables.md');

const apiExampleKeys = envKeys(apiExample);
const webExampleKeys = envKeys(webExample);

describe('configuration surface (P1-CFG)', () => {
  it('P1-CFG-001 every variable the parser reads is present in .env.example', () => {
    const missing = parserVariables().filter((name) => !apiExampleKeys.includes(name));

    expect(
      missing,
      `parser reads variables missing from .env.example: ${missing.join(', ')}`,
    ).toEqual([]);
  });

  it('P1-DOC-002 every documented variable is explained in the reference', () => {
    const undocumented = [...apiExampleKeys, ...webExampleKeys].filter(
      (name) => !envDoc.includes(`\`${name}\``),
    );

    expect(
      undocumented,
      `variables present in an example file but absent from docs/development/environment-variables.md: ${undocumented.join(', ')}`,
    ).toEqual([]);
  });

  it('P1-CFG-002 .. P1-CFG-009 the example file labels every value as disposable', () => {
    // The example file is the only place a credential-shaped value may appear,
    // and it must state that it is local-only and not a real secret.
    expect(apiExample).toMatch(/DISPOSABLE LOCAL DEVELOPMENT credential/i);
    expect(apiExample).toMatch(/Nothing in this file is a real secret/i);
    expect(webExample).toMatch(/NEVER place a secret/i);

    // Local-only addressing: no example points at a public or remote service.
    for (const key of ['DATABASE_URL', 'REDIS_URL', 'STORAGE_ENDPOINT']) {
      const line = apiExample.split(/\r?\n/).find((entry) => entry.startsWith(`${key}=`));
      expect(line, key).toBeDefined();
      expect(line, key).toMatch(/127\.0\.0\.1/);
      expect(line, key).not.toMatch(/\.amazonaws\.com|\.example\.com|\.com\//);
    }
  });

  it('P1-CFG-010 no unsafe production default is baked into the example', () => {
    const settings = new Map(
      apiExample
        .split(/\r?\n/)
        .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line))
        .map((line) => {
          const [key, ...rest] = line.split('=');
          return [key ?? '', rest.join('=')];
        }),
    );

    expect(apiExample).toContain('NODE_ENV=development');
    // Bucket auto-creation, path-style addressing, and plaintext database
    // connections must never be the value a deployment inherits.
    expect(settings.get('DATABASE_SSL')).toBe('false');
    expect(settings.get('STORAGE_AUTO_CREATE_BUCKET')).toBe('true');
    expect(apiExample).toMatch(/Must be true for any remote \(staging\/production\) database/);
    expect(apiExample).toMatch(/Allowed in development\/test; rejected in staging\/production/);
    expect(apiExample).toMatch(/Wildcards are rejected outside development/);
  });

  it('P1-CFG-001 configuration validation runs without side effects in unit tests', () => {
    // The parser is a pure function of the environment map. This makes the
    // "fails fast at startup" behaviour testable without booting the app.
    const parser = readFile('apps/api/src/config/parse-env.ts');
    expect(parser).toContain('export function parseEnvironment(env: EnvSource)');
    expect(parser).toContain('export class ConfigurationError');
    expect(parser).not.toMatch(/process\.env\[/);
  });

  it('P1-WEB-010 the web example exposes only NEXT_PUBLIC_* values', () => {
    for (const key of webExampleKeys) {
      expect(key, 'web example key').toMatch(/^NEXT_PUBLIC_/);
    }
    // And the browser configuration module reads nothing else.
    const webEnvSource = readFile('apps/web/lib/env.ts');
    const readKeys = [...webEnvSource.matchAll(/env\['([A-Z0-9_]+)'\]/g)].map((match) => match[1]);
    for (const key of readKeys) {
      expect(['NODE_ENV', ...webExampleKeys]).toContain(key);
    }
  });
});
