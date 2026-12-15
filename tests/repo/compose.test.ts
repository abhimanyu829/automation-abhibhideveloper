import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { exists, readFile, readJson, run } from './helpers';

interface ComposePort {
  readonly published?: string;
  readonly target?: number;
  readonly protocol?: string;
  readonly host_ip?: string;
}

interface ComposeService {
  readonly image?: string;
  readonly container_name?: string;
  readonly restart?: string;
  readonly ports?: readonly (string | ComposePort)[];
  readonly volumes?: readonly (string | Record<string, unknown>)[];
  readonly healthcheck?: {
    readonly test?: readonly string[] | string;
    readonly interval?: string;
    readonly timeout?: string;
    readonly retries?: number;
    readonly start_period?: string;
  };
  readonly security_opt?: readonly string[];
  readonly privileged?: boolean;
  readonly networks?: readonly string[] | Record<string, unknown>;
  readonly environment?: Record<string, string | number | boolean>;
}

interface ComposeFile {
  readonly name?: string;
  readonly services: Record<string, ComposeService>;
  readonly volumes?: Record<string, { readonly name?: string; readonly external?: boolean }>;
  readonly networks?: Record<string, unknown>;
}

const compose = parse(readFile('compose.yaml')) as ComposeFile;
const serviceNames = Object.keys(compose.services);

describe('local infrastructure definition (P1-INF)', () => {
  it('P1-INF-001 the compose file parses and validates with the compose CLI', () => {
    expect(compose.name).toBe('saas-platform');
    expect(serviceNames.sort()).toEqual(['object-storage', 'postgres', 'redis']);

    // `docker compose config` performs schema validation and interpolation
    // without starting anything, so a broken file fails here rather than at
    // `infra:up`. The example environment is supplied explicitly: the compose
    // file declares credentials as REQUIRED, so validation never depends on a
    // developer's local .env.
    const result = run('docker', ['compose', '--env-file', '.env.example', 'config', '--quiet'], {
      timeoutMs: 120_000,
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  });

  it('P1-INF-012 compose declares no credential default: every secret must be supplied', () => {
    const text = readFile('compose.yaml');

    // `:?` makes compose refuse to start when the variable is missing.
    for (const variable of [
      'POSTGRES_SUPERUSER_PASSWORD',
      'SAAS_APP_PASSWORD',
      'SAAS_MIGRATOR_PASSWORD',
      'SAAS_REDIS_PASSWORD',
      'STORAGE_ACCESS_KEY_ID',
      'STORAGE_SECRET_ACCESS_KEY',
    ]) {
      expect(text, variable).toContain(`${variable}:?`);
    }

    // A `:-` fallback for any credential would ship a working password in a
    // tracked file.
    for (const line of text.split(/\r?\n/)) {
      if (/(PASSWORD|SECRET|ACCESS_KEY)/i.test(line) && line.includes('${')) {
        expect(line, line.trim()).not.toContain(':-');
      }
    }
  });

  it('P1-INF-005 every infrastructure image is pinned to an exact version', () => {
    for (const name of serviceNames) {
      const image = compose.services[name]?.image;
      expect(image, name).toBeDefined();
      expect(image).not.toContain(':latest');
      // A pinned tag carries an explicit numeric version (optionally with a
      // distro suffix). A bare `repo` reference would default to `latest`.
      expect(image as string, name).toMatch(/:v?\d+\.\d+/);
    }

    expect(compose.services['postgres']?.image).toBe('postgres:18.7-alpine3.25');
    expect(compose.services['redis']?.image).toBe('redis:8.12.2-alpine3.23');
    expect(compose.services['object-storage']?.image).toBe('versity/versitygw:v1.12.0');
  });

  it('P1-INF-004 published ports are bound to loopback only', () => {
    for (const name of serviceNames) {
      const ports = compose.services[name]?.ports ?? [];
      expect(ports.length, name).toBeGreaterThan(0);

      for (const port of ports) {
        if (typeof port === 'string') {
          expect(port, `${name} port`).toMatch(/^127\.0\.0\.1:/);
          expect(port).not.toContain('0.0.0.0');
        } else {
          expect(port.host_ip, `${name} port host_ip`).toBe('127.0.0.1');
        }
      }
    }
  });

  it('P1-INF-003 every service declares a real readiness health check', () => {
    for (const name of serviceNames) {
      const healthcheck = compose.services[name]?.healthcheck;
      expect(healthcheck, name).toBeDefined();
      expect(healthcheck?.test, name).toBeDefined();
      expect(healthcheck?.interval, name).toMatch(/\d+[sm]/);
      expect(healthcheck?.timeout, name).toMatch(/\d+[sm]/);
      expect(healthcheck?.retries, name).toBeGreaterThan(0);
    }

    // `infra:up` must wait on readiness, not on container start order.
    const scripts = readJson<{ scripts: Record<string, string> }>('package.json').scripts;
    expect(scripts['infra:up']).toContain('--wait');
    expect(scripts['infra:up']).toContain('docker compose up -d');
  });

  it('P1-INF-006/007 data lives in explicitly named volumes that survive a normal stop', () => {
    const volumes = compose.volumes ?? {};
    const volumeNames = Object.keys(volumes).sort();
    expect(volumeNames).toEqual(['object-data', 'postgres-data', 'redis-data']);

    for (const name of volumeNames) {
      expect(volumes[name]?.name, name).toMatch(/^saas-platform-/);
      expect(volumes[name]?.external ?? false).toBe(false);
    }

    // PostgreSQL keeps its data directory on a volume with a stable PGDATA.
    expect(compose.services['postgres']?.volumes?.join(' ')).toContain(
      'postgres-data:/var/lib/postgresql/data',
    );
    expect(compose.services['postgres']?.environment?.['PGDATA']).toBe(
      '/var/lib/postgresql/data/pgdata',
    );

    // A normal stop must not delete volumes.
    const scripts = readJson<{ scripts: Record<string, string> }>('package.json').scripts;
    expect(scripts['infra:down']).toBe('docker compose down');
    expect(scripts['infra:down']).not.toContain('-v');
    expect(scripts['infra:down']).not.toContain('--volumes');
  });

  it('P1-INF-008 the destructive reset path requires explicit confirmation', () => {
    const resetScript = readFile('infra/scripts/reset-infra.mjs');

    // It refuses to run without the flag, warns about data loss, and exits
    // non-zero. `infra:reset` is the only command in the repository that deletes.
    expect(resetScript).toContain('values.yes !== true');
    expect(resetScript).toMatch(/Refusing to reset/i);
    expect(resetScript).toContain('PERMANENTLY DELETE');
    expect(resetScript).toContain('process.exit(1)');
    expect(resetScript).toContain('--volumes');
    expect(readFile('package.json')).toContain('infra:reset');
  });

  it('P1-RED-006 Redis is a SaaS-owned instance, not a shared Activepieces dependency', () => {
    const redis = compose.services['redis'];
    expect(redis?.command?.join(' ')).toContain('--requirepass');
    expect(redis?.command?.join(' ')).toContain('--maxmemory-policy');
    expect(redis?.command?.join(' ')).toContain('noeviction');

    // Phase 1 Redis holds no durable business data; persistence is off and the
    // decision is revisited when real queues arrive.
    expect(redis?.command?.join(' ')).toContain('--appendonly no');

    const env = Object.keys(compose.services['redis']?.environment ?? {});
    for (const key of env) {
      expect(key.toLowerCase()).not.toContain('activepieces');
    }
  });

  it('P1-DB-008/012 the database bootstrap creates least-privilege roles and removes public access', () => {
    const initScript = readFile('infra/docker/postgres/init/01-init-roles.sh').toLowerCase();

    expect(initScript).toContain('saas_app');
    expect(initScript).toContain('saas_migrator');
    expect(initScript).toContain('nosuperuser');
    expect(initScript).toContain('nocreatedb');
    expect(initScript).toContain('nocreaterole');
    expect(initScript).toContain('nobypassrls');
    expect(initScript).toMatch(/revoke all on database/);
    expect(initScript).toMatch(/grant connect/);
    expect(initScript).toMatch(/revoke all on schema public from public/);
    // The runtime role is granted usage only: no CREATE, no ownership.
    expect(initScript).toMatch(/grant usage on schema public to .*app_role/);
    expect(initScript).not.toMatch(/grant (usage, )?create on schema public to .*app_role/);
  });

  it('P1-INF-002 the compose stack contains exactly the Phase 1 SaaS dependencies', () => {
    // No Activepieces services, no Kafka/microservice sprawl: the local stack is
    // intentionally the minimum the application needs.
    expect(serviceNames).toContain('postgres');
    expect(serviceNames).toContain('redis');
    expect(serviceNames).toContain('object-storage');
    expect(serviceNames.some((name) => name.includes('activepieces'))).toBe(false);
    expect(serviceNames.some((name) => name.includes('kafka'))).toBe(false);
    expect(exists('infra/docker/postgres/init/01-init-roles.sh')).toBe(true);
  });

  it('P1-INF-010 the container hardening defaults are set for every service', () => {
    for (const name of serviceNames) {
      const service = compose.services[name];
      expect(service?.security_opt, name).toContain('no-new-privileges:true');
      expect(service?.privileged ?? false, name).toBe(false);
      expect(service?.restart, name).toBe('unless-stopped');
      expect(service?.container_name, name).toMatch(/^saas-/);
    }

    // All three dependencies sit on a dedicated, non-default network.
    expect(compose.networks?.['saas-backend']).toBeDefined();
  });
});
