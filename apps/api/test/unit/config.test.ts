import { describe, expect, it } from 'vitest';
import {
  ConfigurationError,
  formatConfigurationIssues,
  parseEnvironment,
  type AppConfig,
  type EnvSource,
} from '../../src/config/parse-env';
import { MINIMAL_ENV, PRODUCTION_ENV, envWith } from '../helpers/config-fixture';

/** Parses and returns the issues, failing the test when parsing unexpectedly succeeds. */
function issuesFrom(env: EnvSource): readonly { variable: string; message: string }[] {
  try {
    parseEnvironment(env);
  } catch (error) {
    if (error instanceof ConfigurationError) {
      return error.issues;
    }
    throw error;
  }
  throw new Error('Expected configuration validation to fail, but it succeeded');
}

/** Parses and returns the issues for a single-variable override. */
function issuesForVariable(
  variable: string,
  value: string,
): readonly { variable: string; message: string }[] {
  return issuesFrom(envWith({ [variable]: value }));
}

function variables(issues: readonly { variable: string }[]): string[] {
  return issues.map((issue) => issue.variable);
}

describe('configuration parsing (P1-CFG)', () => {
  it('P1-CFG-001 parses a complete local environment and applies documented defaults', () => {
    const config: AppConfig = parseEnvironment(envWith({}));

    expect(config.environment).toBe('test');
    expect(config.serviceName).toBe('saas-api');
    expect(config.version).toBe('0.1.0');
    expect(config.logLevel).toBe('info');
    expect(config.api.port).toBe(3001);
    expect(config.api.allowedOrigins).toEqual(['http://127.0.0.1:3000', 'http://localhost:3000']);
    expect(config.database.poolMax).toBe(10);
    expect(config.database.statementTimeoutMs).toBe(5000);
    expect(config.database.ssl).toBe(false);
    expect(config.redis.keyPrefix).toBe('saas:');
    expect(config.redis.maxRetries).toBe(3);
    expect(config.storage.region).toBe('us-east-1');
    expect(config.storage.forcePathStyle).toBe(true);
    expect(config.storage.maxObjectBytes).toBe(5 * 1024 * 1024);
    expect(config.storage.signedUrlTtlSeconds).toBe(60);
    expect(config.storage.autoCreateBucket).toBe(false);
    expect(config.http.bodyLimit).toBe('1mb');
    expect(config.http.bodyLimitBytes).toBe(1024 * 1024);
    expect(config.http.requestTimeoutMs).toBe(15000);
    expect(config.http.trustProxy).toBe(false);
    expect(config.observability.otelEnabled).toBe(false);
    expect(config.observability.otlpEndpoint).toBeNull();
    expect(config.observability.traceSampleRatio).toBe(0.1);
    expect(config.enableDiagnostics).toBe(false);
    expect(config.enableApiDocs).toBe(true);
  });

  it('P1-CFG-002 reports a missing required variable by name', () => {
    const issues = issuesFrom(envWith({ DATABASE_URL: undefined }));

    expect(variables(issues)).toContain('DATABASE_URL');
    expect(issues.find((issue) => issue.variable === 'DATABASE_URL')?.message).toMatch(/required/);
  });

  it('P1-CFG-003 never echoes a configured secret value in the failure message', () => {
    const secret = 'a-very-distinctive-secret-value-8f3a';
    let thrown: unknown;
    try {
      parseEnvironment(
        envWith({
          STORAGE_SECRET_ACCESS_KEY: secret,
          STORAGE_ACCESS_KEY_ID: secret,
          API_PORT: 'not-a-port',
        }),
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ConfigurationError);
    const issues = (thrown as ConfigurationError).issues;
    const rendered = [formatConfigurationIssues(issues), (thrown as Error).message].join('\n');

    expect(rendered).not.toContain(secret);
    expect(rendered).toContain('API_PORT');
    expect(rendered).toContain('Reference:');
  });

  it('P1-CFG-004 rejects a non-numeric port and names the variable', () => {
    const issues = issuesForVariable('API_PORT', 'three-thousand');

    expect(issues).toHaveLength(1);
    expect(issues[0]?.variable).toBe('API_PORT');
    expect(issues[0]?.message).toMatch(/whole number/);
  });

  it('P1-CFG-005 rejects an out-of-range port', () => {
    const issues = issuesForVariable('API_PORT', '70000');

    expect(issues[0]?.variable).toBe('API_PORT');
    expect(issues[0]?.message).toMatch(/65535/);
  });

  it('P1-CFG-006 rejects an unsupported log level', () => {
    const issues = issuesForVariable('LOG_LEVEL', 'verbose');

    expect(issues[0]?.variable).toBe('LOG_LEVEL');
    expect(issues[0]?.message).toMatch(/must be one of/);
  });

  it('P1-CFG-007 rejects a database URL with the wrong scheme', () => {
    const issues = issuesForVariable('DATABASE_URL', 'mysql://saas_app:pw@127.0.0.1:3306/saas');

    expect(issues[0]?.variable).toBe('DATABASE_URL');
    expect(issues[0]?.message).toMatch(/schemes/);
  });

  it('P1-CFG-008 rejects a database URL without a database name', () => {
    const issues = issuesForVariable('DATABASE_URL', 'postgres://saas_app:pw@127.0.0.1:5432');

    expect(issues.some((issue) => issue.message.match(/database name/))).toBe(true);
  });

  it('P1-CFG-009 parses byte-size limits and rejects nonsense', () => {
    const config = parseEnvironment(envWith({ HTTP_BODY_LIMIT: '2mb' }));
    expect(config.http.bodyLimitBytes).toBe(2 * 1024 * 1024);

    const issues = issuesForVariable('HTTP_BODY_LIMIT', 'banana');
    expect(issues[0]?.variable).toBe('HTTP_BODY_LIMIT');
    expect(issues[0]?.message).toMatch(/256kb or 1mb/);
  });

  it('P1-CFG-010 parses an origin allowlist, normalising entries', () => {
    const config = parseEnvironment(
      envWith({ WEB_ALLOWED_ORIGINS: ' https://app.example.com , http://127.0.0.1:3000 ' }),
    );

    expect(config.api.allowedOrigins).toEqual(['https://app.example.com', 'http://127.0.0.1:3000']);
  });

  it('P1-CFG-011 rejects an allowlist entry that is a path, not an origin', () => {
    const issues = issuesForVariable('WEB_ALLOWED_ORIGINS', 'https://app.example.com/login');

    expect(issues[0]?.variable).toBe('WEB_ALLOWED_ORIGINS');
    expect(issues[0]?.message).toMatch(/origins only/);
  });

  it('P1-CFG-012 accepts a fully hardened production environment', () => {
    const config = parseEnvironment(PRODUCTION_ENV);

    expect(config.environment).toBe('production');
    expect(config.database.ssl).toBe(true);
    expect(config.redis.url.startsWith('rediss://')).toBe(true);
    expect(config.storage.forcePathStyle).toBe(false);
    expect(config.enableApiDocs).toBe(false);
    expect(config.enableDiagnostics).toBe(false);
    expect(config.api.allowedOrigins).toEqual(['https://app.example.com']);
  });

  it('P1-CFG-013 production refuses a database superuser role', () => {
    const issues = issuesFrom({
      ...PRODUCTION_ENV,
      DATABASE_URL: 'postgres://postgres:placeholder@db.internal:5432/saas',
    });

    expect(variables(issues)).toContain('DATABASE_URL');
    expect(issues.find((issue) => issue.variable === 'DATABASE_URL')?.message).toMatch(
      /administrative/,
    );
  });

  it('P1-CFG-014 production requires database TLS', () => {
    const issues = issuesFrom({ ...PRODUCTION_ENV, DATABASE_SSL: 'false' });

    expect(variables(issues)).toContain('DATABASE_SSL');
  });

  it('P1-CFG-015 production requires Redis TLS', () => {
    const issues = issuesFrom({ ...PRODUCTION_ENV, REDIS_URL: 'redis://:pw@cache.internal:6379' });

    expect(variables(issues)).toContain('REDIS_URL');
    expect(issues.find((issue) => issue.variable === 'REDIS_URL')?.message).toMatch(/TLS/);
  });

  it('P1-CFG-016 production forbids a wildcard origin', () => {
    const issues = issuesFrom({ ...PRODUCTION_ENV, WEB_ALLOWED_ORIGINS: '*' });

    expect(variables(issues)).toContain('WEB_ALLOWED_ORIGINS');
    expect(issues.find((issue) => issue.variable === 'WEB_ALLOWED_ORIGINS')?.message).toMatch(
      /wildcard/,
    );
  });

  it('P1-CFG-017 production forbids diagnostics and API documentation', () => {
    const withDiagnostics = issuesFrom({ ...PRODUCTION_ENV, ENABLE_DIAGNOSTICS: 'true' });
    expect(variables(withDiagnostics)).toContain('ENABLE_DIAGNOSTICS');

    const withDocs = issuesFrom({ ...PRODUCTION_ENV, ENABLE_API_DOCS: 'true' });
    expect(variables(withDocs)).toContain('ENABLE_API_DOCS');
  });

  it('P1-CFG-018 production forbids path-style storage and bucket auto-creation', () => {
    const pathStyle = issuesFrom({ ...PRODUCTION_ENV, STORAGE_FORCE_PATH_STYLE: 'true' });
    expect(variables(pathStyle)).toContain('STORAGE_FORCE_PATH_STYLE');

    const autoCreate = issuesFrom({ ...PRODUCTION_ENV, STORAGE_AUTO_CREATE_BUCKET: 'true' });
    expect(variables(autoCreate)).toContain('STORAGE_AUTO_CREATE_BUCKET');
  });

  it('P1-CFG-019 production requires an explicit public base URL and origin allowlist', () => {
    const issues = issuesFrom({ ...PRODUCTION_ENV, API_PUBLIC_BASE_URL: undefined });

    expect(variables(issues)).toContain('API_PUBLIC_BASE_URL');
  });

  it('P1-CFG-020 rejects an invalid bucket name', () => {
    const issues = issuesForVariable('STORAGE_BUCKET', 'Invalid_Bucket_Name');

    expect(issues[0]?.variable).toBe('STORAGE_BUCKET');
    expect(issues[0]?.message).toMatch(/bucket name/);
  });

  it('P1-CFG-021 ignores unknown variables instead of failing', () => {
    const config = parseEnvironment(envWith({ SOME_UNRELATED_SETTING: 'whatever' }));

    expect(config.serviceName).toBe('saas-api');
  });

  it('P1-CFG-022 collects every problem at once rather than stopping at the first', () => {
    const issues = issuesFrom(
      envWith({ API_PORT: 'nope', LOG_LEVEL: 'nope', HTTP_BODY_LIMIT: 'nope' }),
    );

    expect(variables(issues)).toEqual(
      expect.arrayContaining(['API_PORT', 'LOG_LEVEL', 'HTTP_BODY_LIMIT']),
    );
  });

  it('P1-CFG-023 requires an OTLP endpoint when telemetry is enabled', () => {
    const issues = issuesForVariable('OTEL_ENABLED', 'true');

    expect(variables(issues)).toContain('OTEL_EXPORTER_OTLP_ENDPOINT');
  });

  it('P1-CFG-024 treats an empty variable the same as an absent one', () => {
    const config = parseEnvironment(envWith({ LOG_LEVEL: '   ', API_PORT: '' }));

    expect(config.logLevel).toBe('info');
    expect(config.api.port).toBe(3001);
  });
});

describe('configuration fixtures (P1-CFG, guard rail)', () => {
  it('P1-CFG-025 the minimal fixture is genuinely minimal but complete', () => {
    expect(Object.keys(MINIMAL_ENV).length).toBeLessThan(10);
    expect(() => parseEnvironment(envWith({}, MINIMAL_ENV))).not.toThrow();
  });
});

describe('production secret and origin guards (SEC-208, SEC-215, SEC-216)', () => {
  it('SEC-208 production refuses a wildcard origin, so credentialed CORS cannot be opened', () => {
    const issues = issuesFrom(envWith({ WEB_ALLOWED_ORIGINS: '*' }, PRODUCTION_ENV));

    expect(variables(issues)).toContain('WEB_ALLOWED_ORIGINS');

    // The same value is accepted outside production. That direction matters: it proves this
    // assertion is about the production refusal rather than about a fixture that never parses.
    const local = parseEnvironment(envWith({ WEB_ALLOWED_ORIGINS: '*' }, MINIMAL_ENV));
    expect(local.api.allowedOrigins).toEqual(['*']);
  });

  it('SEC-215 production refuses to start without the identity values it depends on', () => {
    const missingKey = issuesFrom(envWith({ AUTH_MFA_ENCRYPTION_KEY: undefined }, PRODUCTION_ENV));
    expect(variables(missingKey)).toContain('AUTH_MFA_ENCRYPTION_KEY');

    const missingOrigins = issuesFrom(envWith({ WEB_ALLOWED_ORIGINS: undefined }, PRODUCTION_ENV));
    expect(variables(missingOrigins)).toContain('WEB_ALLOWED_ORIGINS');

    const missingBase = issuesFrom(envWith({ API_PUBLIC_BASE_URL: undefined }, PRODUCTION_ENV));
    expect(variables(missingBase)).toContain('API_PUBLIC_BASE_URL');

    // The untouched fixture still parses, so each refusal above is attributable to the value
    // that was removed rather than to a production fixture that no longer satisfies the rules.
    expect(() => parseEnvironment(PRODUCTION_ENV)).not.toThrow();
  });

  it('SEC-216 a secret published in the repository is refused in a production-like environment', () => {
    const publishedKey = issuesFrom(
      envWith({ AUTH_MFA_ENCRYPTION_KEY: 'a'.repeat(64) }, PRODUCTION_ENV),
    );
    expect(variables(publishedKey)).toContain('AUTH_MFA_ENCRYPTION_KEY');
    expect(
      publishedKey.find((issue) => issue.variable === 'AUTH_MFA_ENCRYPTION_KEY')?.message,
    ).toMatch(/published in \.env\.example/u);

    // A single repeated character is refused even though it is not the published value: no
    // generated AES-256 key looks like that. This is the second, independent rule.
    const repeatedKey = issuesFrom(
      envWith({ AUTH_MFA_ENCRYPTION_KEY: 'b'.repeat(64) }, PRODUCTION_ENV),
    );
    expect(variables(repeatedKey)).toContain('AUTH_MFA_ENCRYPTION_KEY');

    const publishedDatabasePassword = issuesFrom(
      envWith(
        { DATABASE_URL: 'postgres://saas_app:saas_app_local_dev_pw@db.internal:5432/saas' },
        PRODUCTION_ENV,
      ),
    );
    expect(variables(publishedDatabasePassword)).toContain('DATABASE_URL');

    // A generated key passes, which is what makes the three refusals above meaningful.
    const generated = '9f2c4b7ae130d5c6084f2b9a7c1e35d8049ab6c2e7f315d9a0b8c6e2f4d7135a';
    expect(() =>
      parseEnvironment(envWith({ AUTH_MFA_ENCRYPTION_KEY: generated }, PRODUCTION_ENV)),
    ).not.toThrow();

    // Outside production the published value is the documented developer experience.
    expect(() =>
      parseEnvironment(envWith({ AUTH_MFA_ENCRYPTION_KEY: 'a'.repeat(64) }, MINIMAL_ENV)),
    ).not.toThrow();
  });
});
