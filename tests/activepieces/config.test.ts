import fs from 'node:fs';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { apEnv, AP_ENV_FILE, envValue } from './support/deployment';
import { mintWorkerToken } from '../../infra/activepieces/scripts/lib/worker-token.mjs';
import { repoPath, repoRoot, run } from '../repo/helpers';

/**
 * Configuration and secret-handling checks (P2-CFG).
 *
 * The validator is exercised as a subprocess against purpose-built fixtures, so
 * each assertion proves the real fail-closed behaviour rather than restating the
 * rule in the test. Fixtures live under the git-ignored artifacts directory.
 */

const FIXTURE_DIR = path.join(repoRoot, 'artifacts', 'ap-config-fixtures');

const HEX32 = '0f1e2d3c4b5a69788796a5b4c3d2e1f0';
const HEX64 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';

function baseConfig(): Map<string, string> {
  return new Map<string, string>([
    ['AP_EDITION', 'ee'],
    ['AP_ENVIRONMENT', 'prod'],
    ['AP_FRONTEND_URL', 'http://127.0.0.1:8080'],
    ['AP_ENCRYPTION_KEY', HEX32],
    ['AP_JWT_SECRET', HEX64],
    // Phase 3: the worker presents a pre-signed WORKER token, so the fixture
    // must carry one that is actually signed by the fixture's JWT secret —
    // otherwise the validator's signature check (correctly) rejects it.
    ['AP_WORKER_TOKEN', mintWorkerToken(HEX64)],
    ['AP_ENGINE_EXECUTABLE_PATH', 'dist/packages/engine/main.js'],
    ['AP_TELEMETRY_ENABLED', 'false'],
    ['AP_DB_TYPE', 'POSTGRES'],
    ['AP_POSTGRES_HOST', 'postgres'],
    ['AP_POSTGRES_PORT', '5432'],
    ['AP_POSTGRES_DATABASE', 'activepieces'],
    ['AP_POSTGRES_USERNAME', 'ap_app'],
    ['AP_POSTGRES_PASSWORD', 'testonlypostgrespassword'],
    ['AP_POSTGRES_USE_SSL', 'false'],
    ['AP_POSTGRES_POOL_SIZE', '20'],
    ['AP_POSTGRES_SUPERUSER_PASSWORD', HEX64],
    ['AP_REDIS_TYPE', 'STANDALONE'],
    ['AP_REDIS_HOST', 'redis'],
    ['AP_REDIS_PORT', '6379'],
    ['AP_REDIS_USER', 'default'],
    ['AP_REDIS_PASSWORD', 'testonlyredispassword'],
    ['AP_REDIS_USE_SSL', 'false'],
    ['AP_REDIS_FAILED_JOB_RETENTION_DAYS', '7'],
    ['AP_EXECUTION_MODE', 'SANDBOX_CODE_ONLY'],
    ['AP_WORKER_CONCURRENCY', '1'],
    ['AP_REUSE_SANDBOX', 'true'],
    ['AP_SANDBOX_MEMORY_LIMIT', '1048576'],
    ['AP_FLOW_TIMEOUT_SECONDS', '600'],
    ['AP_TRIGGER_TIMEOUT_SECONDS', '60'],
    ['AP_NETWORK_MODE', 'STRICT'],
    ['AP_SSRF_ALLOW_LIST', '10.213.248.10'],
    ['AP_MAX_FILE_SIZE_MB', '25'],
    ['AP_MAX_FLOW_RUN_LOG_SIZE_MB', '50'],
    ['AP_MAX_WEBHOOK_PAYLOAD_SIZE_MB', '25'],
    ['AP_WEBHOOK_TIMEOUT_SECONDS', '30'],
    ['AP_EXECUTION_DATA_RETENTION_DAYS', '30'],
    ['AP_PAUSED_FLOW_TIMEOUT_DAYS', '29'],
    ['AP_FILE_STORAGE_LOCATION', 'S3'],
    ['AP_S3_ENDPOINT', 'http://object-storage:10000'],
    ['AP_S3_BUCKET', 'activepieces-local-private'],
    ['AP_S3_REGION', 'us-east-1'],
    ['AP_S3_ACCESS_KEY_ID', 'ap_local_access'],
    ['AP_S3_SECRET_ACCESS_KEY', 'testonlys3secret'],
    ['AP_S3_USE_SIGNED_URLS', 'false'],
    ['AP_PIECES_SYNC_MODE', 'OFFICIAL_AUTO'],
    ['AP_TRIGGER_DEFAULT_POLL_INTERVAL', '5'],
    ['AP_HOST_PORT', '8080'],
    ['AP_POSTGRES_HOST_PORT', '55833'],
    ['AP_REDIS_HOST_PORT', '56380'],
    ['AP_STORAGE_HOST_PORT', '59001'],
  ]);
}

let fixtureCounter = 0;

function writeFixture(overrides: Record<string, string | undefined> = {}): string {
  const entries = baseConfig();
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) entries.delete(key);
    else entries.set(key, value);
  }

  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  fixtureCounter += 1;
  const file = path.join(FIXTURE_DIR, `fixture-${fixtureCounter}-${Date.now()}.env`);
  fs.writeFileSync(file, `${[...entries].map(([key, value]) => `${key}=${value}`).join('\n')}\n`);
  return file;
}

function validate(file: string) {
  return run('node', [
    path.join('infra', 'activepieces', 'scripts', 'validate-config.mjs'),
    '--file',
    file,
  ]);
}

afterAll(() => {
  fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
});

describe('configuration validation (P2-CFG)', () => {
  it('P2-CFG-001 accepts a complete, valid configuration', () => {
    const result = validate(writeFixture());

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('configuration valid');
  });

  it('P2-CFG-002 refuses to start when a required value is missing', () => {
    const result = validate(writeFixture({ AP_POSTGRES_PASSWORD: undefined }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_POSTGRES_PASSWORD');
    expect(result.stderr).toContain('required');
  });

  it('P2-CFG-003 rejects a malformed encryption key', () => {
    const result = validate(writeFixture({ AP_ENCRYPTION_KEY: 'not-a-hex-key' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_ENCRYPTION_KEY');
    expect(result.stderr).toContain('hexadecimal');
  });

  it('P2-CFG-003 rejects an encryption key of the wrong length', () => {
    // 30 hex characters: the vendor generates 32 (16 bytes).
    const result = validate(writeFixture({ AP_ENCRYPTION_KEY: 'a'.repeat(30) }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_ENCRYPTION_KEY');
    expect(result.stderr).toContain('32');
  });

  it('P2-CFG-004 rejects a boolean that is not exactly true or false', () => {
    const result = validate(writeFixture({ AP_TELEMETRY_ENABLED: 'yes' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_TELEMETRY_ENABLED');
    expect(result.stderr).toContain('exactly "true" or "false"');
  });

  it('P2-CFG-005 rejects a non-integer numeric value', () => {
    const result = validate(writeFixture({ AP_WORKER_CONCURRENCY: '10.5' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_WORKER_CONCURRENCY');
    expect(result.stderr).toContain('whole number');
  });

  it('P2-CFG-005 rejects an out-of-range numeric value', () => {
    const result = validate(writeFixture({ AP_POSTGRES_PORT: '99999' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_POSTGRES_PORT');
    expect(result.stderr).toContain('65535');
  });

  it('P2-CFG-001 rejects a value that is still a placeholder', () => {
    const result = validate(writeFixture({ AP_JWT_SECRET: 'CHANGE_ME_JWT_SECRET' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('placeholder');
  });

  it('P2-CFG-003 rejects .env and reports a missing configuration file clearly', () => {
    const result = validate(path.join(FIXTURE_DIR, 'does-not-exist.env'));

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('not found');
  });
});

describe('security posture invariants (P2-SEC / P2-CFG)', () => {
  it('P2-SEC-001 refuses UNSANDBOXED execution', () => {
    const result = validate(writeFixture({ AP_EXECUTION_MODE: 'UNSANDBOXED' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('SANDBOX_CODE_ONLY');
  });

  it('P2-SEC-001 refuses process-level sandbox modes that need CAP_SYS_ADMIN', () => {
    const result = validate(writeFixture({ AP_EXECUTION_MODE: 'SANDBOX_PROCESS' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('CAP_SYS_ADMIN');
  });

  it('P2-SEC-010 refuses UNRESTRICTED egress', () => {
    const result = validate(writeFixture({ AP_NETWORK_MODE: 'UNRESTRICTED' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_NETWORK_MODE');
  });

  it('P2-SEC-012 refuses a broad private CIDR in the SSRF allow-list', () => {
    const result = validate(writeFixture({ AP_SSRF_ALLOW_LIST: '10.0.0.0/8' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('wider than /29');
  });

  it('P2-SEC-010 refuses STRICT egress with an empty allow-list in a split app/worker topology', () => {
    // Measured failure: with an empty allow-list the worker cannot deliver
    // progress callbacks to the app and every run ends in INTERNAL_ERROR.
    const result = validate(writeFixture({ AP_SSRF_ALLOW_LIST: '' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('INTERNAL_ERROR');
  });

  it('P2-STO-014 refuses an execution-data retention window that would race the paused-flow timeout', () => {
    const result = validate(
      writeFixture({ AP_EXECUTION_DATA_RETENTION_DAYS: '10', AP_PAUSED_FLOW_TIMEOUT_DAYS: '30' }),
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_PAUSED_FLOW_TIMEOUT_DAYS');
  });
});

describe('separation from the SaaS platform (P2-ARC)', () => {
  it('P2-ARC-003 refuses the SaaS database password', () => {
    const result = validate(writeFixture({ AP_POSTGRES_PASSWORD: 'saas_app_local_dev_pw' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_POSTGRES_PASSWORD');
  });

  it('P2-ARC-004 refuses the SaaS Redis password', () => {
    const result = validate(writeFixture({ AP_REDIS_PASSWORD: 'saas_redis_local_dev_pw' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_REDIS_PASSWORD');
  });

  it('P2-ARC-003 refuses the SaaS database name', () => {
    const result = validate(writeFixture({ AP_POSTGRES_DATABASE: 'saas' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_POSTGRES_DATABASE');
  });

  it('P2-ARC-005 refuses the SaaS bucket namespace', () => {
    const result = validate(writeFixture({ AP_S3_BUCKET: 'saas-local-private' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('AP_S3_BUCKET');
  });

  it('P2-ARC-002 refuses a host port owned by the SaaS stack', () => {
    const result = validate(writeFixture({ AP_HOST_PORT: '3001' }));

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('SaaS API');
  });
});

describe('secret handling (P2-CFG)', () => {
  it('P2-CFG-006 the generated .env is ignored by Git', () => {
    const ignored = run('git', ['check-ignore', '-q', AP_ENV_FILE]);
    expect(ignored.status, 'infra/activepieces/.env must be git-ignored').toBe(0);

    const tracked = run('git', ['ls-files', '--error-unmatch', AP_ENV_FILE]);
    expect(tracked.status, 'infra/activepieces/.env must not be tracked').not.toBe(0);
  });

  it('P2-CFG-007 .env.example contains placeholders only, never a live secret', () => {
    const example = fs.readFileSync(repoPath('infra/activepieces/.env.example'), 'utf8');

    // No 32- or 64-character hex literal (the two secret shapes) anywhere.
    expect(example).not.toMatch(/=\s*[0-9a-f]{32}\s*$/m);
    expect(example).not.toMatch(/=\s*[0-9a-f]{64}\s*$/m);
    // The volatile keys are explicitly placeholders for the generator.
    for (const key of [
      'AP_ENCRYPTION_KEY',
      'AP_JWT_SECRET',
      'AP_POSTGRES_PASSWORD',
      'AP_REDIS_PASSWORD',
    ]) {
      const line = example.split(/\r?\n/).find((entry) => entry.startsWith(`${key}=`)) ?? '';
      expect(line, `${key} must be a CHANGE_ME placeholder in .env.example`).toContain('CHANGE_ME');
    }
  });

  it('P2-CFG-009 the encryption key is unique and not reused from the SaaS stack', () => {
    const apKey = envValue('AP_ENCRYPTION_KEY');
    expect(apKey).toMatch(/^[0-9a-f]{32}$/);

    const saasEnv = fs.readFileSync(repoPath('.env'), 'utf8');
    expect(saasEnv).not.toContain(apKey);
  });

  it('P2-CFG-010 the JWT secret is unique and not reused from the SaaS stack', () => {
    const apSecret = envValue('AP_JWT_SECRET');
    expect(apSecret).toMatch(/^[0-9a-f]{64}$/);

    const saasEnv = fs.readFileSync(repoPath('.env'), 'utf8');
    expect(saasEnv).not.toContain(apSecret);
  });

  it('P2-CFG-011 generated secrets match the vendor documented formats', () => {
    // openssl rand -hex 16 -> 32 characters; openssl rand -hex 32 -> 64.
    expect(envValue('AP_ENCRYPTION_KEY')).toHaveLength(32);
    expect(envValue('AP_JWT_SECRET')).toHaveLength(64);
    expect(envValue('AP_POSTGRES_PASSWORD')).toHaveLength(64);
  });

  it('P2-CFG-004 the live configuration passes the validator', () => {
    const result = run('node', [
      path.join('infra', 'activepieces', 'scripts', 'validate-config.mjs'),
    ]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('configuration valid');
    expect(apEnv().get('AP_NETWORK_MODE')).toBe('STRICT');
    expect(apEnv().get('AP_EXECUTION_MODE')).toBe('SANDBOX_CODE_ONLY');
  });
});
