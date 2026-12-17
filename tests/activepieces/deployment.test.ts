import fs from 'node:fs';

import { afterAll, describe, expect, it } from 'vitest';

import {
  api,
  apiBase,
  compose,
  composePs,
  envValue,
  inspect,
  operatorToken,
} from './support/deployment';
import { repoPath, run } from '../repo/helpers';

/**
 * Deployment, topology and isolation checks (P2-DPL, P2-APP, P2-DB, P2-RED,
 * P2-STO, P2-ARC, P2-OPS).
 *
 * Everything is observed on the live stack started by `pnpm ap:up`.
 */

const APP_IMAGE = 'ghcr.io/activepieces/activepieces:0.95.0';

function inspectField(container: string, jsonPath: string): string {
  const result = run('docker', ['inspect', '--format', jsonPath, container]);
  expect(result.status, `docker inspect ${container} failed: ${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

function logs(container: string): string {
  const result = run('docker', ['logs', container], { timeoutMs: 120_000 });
  // `docker logs` writes container stderr to this process's stderr, so a healthy
  // container can still come back with a non-zero status on Windows.
  const combined = `${result.stdout}\n${result.stderr}`;
  expect(combined.length, `no logs for ${container}`).toBeGreaterThan(0);
  return combined;
}

/**
 * Host side of every published port mapping, e.g. `127.0.0.1:55833`.
 *
 * `docker compose port` answers `<containerPort>/tcp -> <hostIp>:<hostPort>`.
 */
function publishedHosts(service: string): string[] {
  const mapping = compose(['port', service]);
  expect(mapping.status, `port lookup for ${service} failed`).toBe(0);
  return mapping.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => (line.split('->')[1] ?? '').trim());
}

const secrets = (): string[] =>
  [
    envValue('AP_ENCRYPTION_KEY'),
    envValue('AP_JWT_SECRET'),
    envValue('AP_POSTGRES_PASSWORD'),
    envValue('AP_POSTGRES_SUPERUSER_PASSWORD'),
    envValue('AP_REDIS_PASSWORD'),
    envValue('AP_S3_SECRET_ACCESS_KEY'),
  ].filter((value) => value.length >= 8 && !value.startsWith('CHANGE_ME'));

describe('deployment shape (P2-DPL)', () => {
  it('P2-DPL-001 the Compose file is valid and all five services run healthy', () => {
    const config = compose(['config', '--quiet']);
    expect(config.status, config.stderr).toBe(0);

    const services = composePs();
    expect(services).toHaveLength(5);

    for (const entry of services) {
      expect(entry.State, `${entry.Service} state`).toBe('running');
      expect(entry.Health, `${entry.Service} health`).toBe('healthy');
    }
    expect(services.map((entry) => entry.Service).sort()).toEqual([
      'app',
      'object-storage',
      'postgres',
      'redis',
      'worker',
    ]);
  });

  it('P2-DPL-003 every image is pinned to an explicit version, never a floating tag', () => {
    const composeText = fs.readFileSync(repoPath('infra/activepieces/compose.yaml'), 'utf8');

    expect(composeText).toContain(APP_IMAGE);
    expect(composeText).toContain('pgvector/pgvector:0.8.0-pg14');
    expect(composeText).toContain('redis:7.0.7');
    expect(composeText).toContain('versity/versitygw:v1.12.0');
    expect(composeText).not.toMatch(/^\s*image:.*:latest\s*$/m);
    expect(composeText).not.toMatch(/^\s*image:\s*[a-z0-9/._-]+\s*$/m);
  });

  it('P2-DPL-003 the running app and worker use the same pinned release', () => {
    const appImage = inspectField('ap-app', '{{.Config.Image}}');
    const workerImage = inspectField('activepieces-worker-1', '{{.Config.Image}}');

    expect(appImage).toBe(APP_IMAGE);
    expect(workerImage).toBe(APP_IMAGE);
  });

  it('P2-DPL-013 the running image is resolved to an immutable digest', () => {
    const digests = run('docker', [
      'image',
      'inspect',
      APP_IMAGE,
      '--format',
      '{{json .RepoDigests}}',
    ]);
    expect(digests.status, digests.stderr).toBe(0);

    expect(digests.stdout).toContain('ghcr.io/activepieces/activepieces@sha256:');
    // The digest recorded in docs/phase-2/release-and-configuration-inventory.md
    expect(digests.stdout).toContain(
      'sha256:bd0e6e935689f8a644a912db9511c2d71b944d90a15e128b1eff7535eb1adf39',
    );
  });

  it('P2-DPL-005 each service has its own persistent volume, named per system', () => {
    const volumes = run('docker', ['volume', 'ls', '--format', '{{.Name}}']);
    const names = volumes.stdout.split(/\r?\n/).map((line) => line.trim());

    for (const volume of [
      'activepieces-postgres-data',
      'activepieces-redis-data',
      'activepieces-object-data',
      'activepieces-cache',
    ]) {
      expect(names, `${volume} must exist`).toContain(volume);
    }
  });

  it('P2-DPL-010 published ports are bound to loopback only', () => {
    for (const service of ['postgres', 'redis', 'object-storage', 'app']) {
      const hosts = publishedHosts(service);
      expect(hosts.length, `${service} publishes no port`).toBeGreaterThan(0);
      for (const host of hosts) {
        expect(host, `${service} must not be published on a public interface`).toMatch(
          /^127\.0\.0\.1:\d+$/,
        );
        expect(host).not.toContain('0.0.0.0');
        expect(host).not.toContain(':::');
      }
    }
  });
});

describe('application (P2-APP)', () => {
  it('P2-APP-001 the web UI is served', async () => {
    const response = await fetch(apiBase());

    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body.toLowerCase()).toContain('<!doctype html');
  });

  it('P2-APP-004 the documented health endpoint reports healthy', async () => {
    const response = await fetch(`${apiBase()}/api/v1/health`);
    const body = (await response.json()) as { status?: string };

    expect(response.status).toBe(200);
    expect(body.status).toBe('Healthy');
  });

  it('P2-APP-005 the health probe fails when the port is not answering (negative control)', () => {
    // The container healthcheck is a node fetch that exits non-zero on failure.
    // Point it at a closed port to prove the probe detects an unavailable app.
    const probe = run('docker', [
      'exec',
      'ap-app',
      'node',
      '-e',
      "fetch('http://127.0.0.1:9/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
    ]);

    expect(probe.status).not.toBe(0);
  });

  it('P2-APP-007 the running release matches the pinned version', async () => {
    const token = await operatorToken();
    const flags = await api('GET', '/flags', { token });

    expect(flags.status).toBe(200);
    const body = flags.body as {
      CURRENT_VERSION?: string;
      EDITION?: string;
      PGVECTOR_AVAILABLE?: boolean;
    };
    expect(body.CURRENT_VERSION).toBe('0.95.0');
    expect(body.EDITION).toBe('ee');
    expect(body.PGVECTOR_AVAILABLE).toBe(true);
  });

  it('P2-APP-008 the worker can reach the app over the private network', () => {
    const probe = run('docker', [
      'exec',
      'activepieces-worker-1',
      'node',
      '-e',
      "fetch('http://app/api/v1/health').then(async r=>{process.stdout.write(String(r.status));process.exit(r.ok?0:1)}).catch(()=>process.exit(1))",
    ]);

    expect(probe.status, probe.stderr).toBe(0);
    expect(probe.stdout.trim()).toBe('200');
  });

  it('P2-APP-009 the worker has registered with the app', async () => {
    const token = await operatorToken();
    const workers = await api('GET', '/worker-machines', { token });

    expect(workers.status).toBe(200);
    const machines = workers.body as {
      information?: { workerId?: string; cpuUsagePercentage?: number; workerMachineType?: string };
    }[];
    expect(machines.length).toBeGreaterThanOrEqual(1);
    for (const machine of machines) {
      // A machine only appears here if it opened a socket and sent telemetry, so
      // the id plus live CPU numbers are the proof of registration.
      expect(machine.information?.workerId).toMatch(/^worker-/);
      expect(typeof machine.information?.cpuUsagePercentage).toBe('number');
    }
    // The effective worker concurrency is asserted from the worker's own log in
    // P2-OPS-002, which is where the worker states it.
  });

  it('P2-APP-012 the health endpoint reveals nothing about topology or secrets', async () => {
    const body = (await (await fetch(`${apiBase()}/api/v1/health`)).text()).toLowerCase();

    for (const leak of [
      'postgres',
      'redis',
      'password',
      'secret',
      '55833',
      '56380',
      '10.213.248',
    ]) {
      expect(body, `health body must not mention ${leak}`).not.toContain(leak);
    }
  });

  it('P2-DPL-007/P5-217 restarting the app preserves platform data', async () => {
    const token = await operatorToken();
    const before = await api('GET', '/projects', { token });
    const beforeIds = (before.body as { data: { id: string }[] }).data.map((project) => project.id);
    expect(beforeIds.length).toBeGreaterThan(0);

    const restart = compose(['restart', 'app'], 180_000);
    expect(restart.status, restart.stderr).toBe(0);

    // Wait for the container to report healthy again rather than sleeping blindly.
    const deadline = Date.now() + 180_000;
    let healthy = false;
    while (Date.now() < deadline) {
      const entry = composePs().find((service) => service.Service === 'app');
      if (entry?.Health === 'healthy') {
        healthy = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    expect(healthy, 'app did not return to healthy after restart').toBe(true);

    const after = await api('GET', '/projects', { token });
    const afterIds = (after.body as { data: { id: string }[] }).data.map((project) => project.id);
    expect(afterIds.sort()).toEqual(beforeIds.sort());
  });
});

describe('database (P2-DB)', () => {
  it('P2-DB-001 Activepieces uses its own database, not the SaaS database', () => {
    const result = run('docker', [
      'exec',
      'ap-postgres',
      'psql',
      '-U',
      'postgres',
      '-tAc',
      'select datname from pg_database order by 1',
    ]);
    expect(result.status, result.stderr).toBe(0);

    const databases = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    expect(databases).toContain('activepieces');
    expect(databases).not.toContain('saas');
  });

  it('P2-DB-002 the SaaS role does not exist in the Activepieces cluster', () => {
    const result = run('docker', [
      'exec',
      'ap-postgres',
      'psql',
      '-U',
      'postgres',
      '-tAc',
      "select count(*) from pg_roles where rolname in ('saas_app','saas_migrator')",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('0');
  });

  it('P2-DB-003 the application role is not a superuser and cannot bypass row security', () => {
    const result = run('docker', [
      'exec',
      'ap-postgres',
      'psql',
      '-U',
      'postgres',
      '-tAc',
      "select rolsuper || '|' || rolcreatedb || '|' || rolcreaterole || '|' || rolbypassrls from pg_roles where rolname = 'ap_app'",
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe('false|false|false|false');
  });

  it('P2-DB-003 a wrong password is rejected over the network', () => {
    // Connect to the container's bridge address, not 127.0.0.1: the vendor image
    // ships `host all all 127.0.0.1/32 trust` for administrative access inside
    // the container, and every real client (the app, the host, anything else on
    // the compose network) arrives on the bridge address and must authenticate.
    const bridgeAddress = '10.213.248.12';
    const result = run('docker', [
      'exec',
      'ap-postgres',
      'psql',
      `postgresql://ap_app:definitely-the-wrong-password@${bridgeAddress}:5432/activepieces`,
      '-c',
      'select 1',
    ]);

    expect(result.status).not.toBe(0);
    expect(`${result.stderr}${result.stdout}`.toLowerCase()).toContain(
      'password authentication failed',
    );
  });

  it('P2-DB-003 the vendor loopback trust rule is documented and confined to the container', () => {
    // Loopback trust inside the database container is the vendor image default.
    // It is acceptable only because PostgreSQL is never published to a public
    // interface, so this test pins that condition to the trust rule.
    const hba = run('docker', [
      'exec',
      'ap-postgres',
      'cat',
      '/var/lib/postgresql/data/pgdata/pg_hba.conf',
    ]);
    expect(hba.status, hba.stderr).toBe(0);
    // Commented and blank lines removed, the trust grants must all be loopback.
    const rules = hba.stdout
      .split(/\r?\n/)
      .filter((line) => line.startsWith('host'))
      .join('\n');
    for (const line of rules.split(/\r?\n/)) {
      if (line.includes('trust')) {
        expect(line).toMatch(/127\.0\.0\.1\/32|::1\/128/);
      }
    }
    expect(publishedHosts('postgres').every((host) => host.startsWith('127.0.0.1:'))).toBe(true);
  });

  it('P2-DB-004 PostgreSQL is not reachable from outside loopback', () => {
    const hosts = publishedHosts('postgres');
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatch(/^127\.0\.0\.1:\d+$/);

    const container = inspect('ap-postgres') as {
      HostConfig?: { PortBindings?: Record<string, { HostIp?: string }[]> };
    };
    for (const bindings of Object.values(container.HostConfig?.PortBindings ?? {})) {
      for (const binding of bindings) {
        expect(binding.HostIp).toBe('127.0.0.1');
      }
    }
  });

  it('P2-DB-007 the schema and pgvector extension were migrated by the application itself', () => {
    const tables = run('docker', [
      'exec',
      'ap-postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'activepieces',
      '-tAc',
      "select count(*) from information_schema.tables where table_schema = 'public'",
    ]);
    expect(tables.status, tables.stderr).toBe(0);
    expect(Number(tables.stdout.trim())).toBeGreaterThan(20);

    const extensions = run('docker', [
      'exec',
      'ap-postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'activepieces',
      '-tAc',
      "select count(*) from pg_extension where extname = 'vector'",
    ]);
    expect(extensions.stdout.trim()).toBe('1');

    const migrations = run('docker', [
      'exec',
      'ap-postgres',
      'psql',
      '-U',
      'postgres',
      '-d',
      'activepieces',
      '-tAc',
      'select count(*) from migrations',
    ]);
    expect(migrations.status, migrations.stderr).toBe(0);
    expect(Number(migrations.stdout.trim())).toBeGreaterThan(10);
  });
});

describe('queue and cache (P2-RED)', () => {
  it('P2-RED-001 Redis requires authentication', () => {
    const result = run('docker', ['exec', 'ap-redis', 'redis-cli', 'ping']);
    const output = `${result.stdout}${result.stderr}`;

    expect(output).toContain('NOAUTH');
  });

  it('P2-RED-002 a wrong Redis password is rejected', () => {
    const result = run('docker', [
      'exec',
      'ap-redis',
      'redis-cli',
      '--no-auth-warning',
      '-a',
      'wrong-password',
      'ping',
    ]);
    const output = `${result.stdout}${result.stderr}`;

    expect(output.toUpperCase()).toContain('WRONGPASS');
    expect(output).not.toContain('PONG');
  });

  it('P2-RED-004 Redis is not reachable from outside loopback', () => {
    const hosts = publishedHosts('redis');
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatch(/^127\.0\.0\.1:\d+$/);
  });

  it('P2-RED-006 Redis is configured for queue durability, not cache eviction', () => {
    const command = inspectField('ap-redis', '{{json .Config.Cmd}}');

    expect(command).toContain('appendonly');
    expect(command).toContain('256mb');
    expect(command).toContain('noeviction');
    // AOF must actually be on disk, not just requested on the command line.
    const aof = run('docker', ['exec', 'ap-redis', 'ls', '/data/appendonlydir']);
    expect(aof.status, 'appendonlydir must exist when AOF is enabled').toBe(0);
  });

  it('P2-RED-012 the queue instance and dataset are separate from the SaaS stack', () => {
    const volumes = inspect('ap-redis') as { Mounts?: { Name?: string; Destination?: string }[] };
    const dataMount = volumes.Mounts?.find((mount) => mount.Destination === '/data');

    expect(dataMount?.Name).toBe('activepieces-redis-data');
  });
});

describe('object storage (P2-STO)', () => {
  it('P2-STO-002 the Activepieces bucket exists and is private', async () => {
    const bucket = envValue('AP_S3_BUCKET');
    const endpoint = `http://127.0.0.1:${envValue('AP_STORAGE_HOST_PORT', '59001')}`;

    const anonymousList = await fetch(`${endpoint}/${bucket}`);
    expect(anonymousList.status, 'anonymous listing must not succeed').not.toBe(200);

    const anonymousObject = await fetch(`${endpoint}/${bucket}/platform/anything`);
    expect(anonymousObject.status, 'anonymous read must not succeed').not.toBe(200);
  });

  it('P2-STO-006 the bucket namespace is distinct from the SaaS bucket', () => {
    const bucket = envValue('AP_S3_BUCKET');

    expect(bucket).not.toMatch(/^saas/);
    const saasCompose = fs.readFileSync(repoPath('compose.yaml'), 'utf8');
    expect(saasCompose).not.toContain(bucket);
  });

  it('P2-STO-007 storage credentials are distinct from the SaaS storage credentials', () => {
    const apAccessKey = envValue('AP_S3_ACCESS_KEY_ID');
    const saasEnv = fs.readFileSync(repoPath('.env'), 'utf8');

    expect(apAccessKey.length).toBeGreaterThan(0);
    const saasAccessKey = /^STORAGE_ACCESS_KEY_ID=(.*)$/m.exec(saasEnv)?.[1]?.trim() ?? '';
    expect(saasAccessKey, 'the SaaS storage access key must exist to compare against').not.toBe('');
    expect(saasAccessKey).not.toBe(apAccessKey);
    expect(envValue('AP_S3_SECRET_ACCESS_KEY')).not.toMatch(/CHANGE_ME/);
    expect(saasEnv).not.toContain(envValue('AP_S3_SECRET_ACCESS_KEY'));
  });

  it('P2-STO-016 the object-storage server is not reachable from outside loopback', () => {
    const hosts = publishedHosts('object-storage');
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatch(/^127\.0\.0\.1:\d+$/);
  });
});

describe('separation from the SaaS platform (P2-ARC)', () => {
  it('P2-ARC-002 the two systems share no Docker network', () => {
    const saas = run('docker', [
      'network',
      'inspect',
      'saas-platform-backend',
      '--format',
      '{{json .Containers}}',
    ]);
    const ap = run('docker', [
      'network',
      'inspect',
      'activepieces-backend',
      '--format',
      '{{json .Containers}}',
    ]);
    expect(ap.status, ap.stderr).toBe(0);

    const apContainers = JSON.parse(ap.stdout) as Record<string, { Name: string }>;
    const apNames = new Set(Object.values(apContainers).map((entry) => entry.Name));

    // Phase 3 added an optional TLS edge tier (ADR-009) and made the worker
    // scalable, so an exact container count is no longer a stable fact — and it
    // was never the security claim. The claim is asserted instead: every platform
    // service is present, and nothing joins this network that is not part of this
    // deployment's own container families.
    for (const expected of ['ap-app', 'ap-postgres', 'ap-redis', 'ap-object-storage']) {
      expect(apNames.has(expected), `${expected} must join the Activepieces network`).toBe(true);
    }
    expect(
      [...apNames].some((name) => name.startsWith('activepieces-worker-')),
      'at least one worker must join the Activepieces network',
    ).toBe(true);
    expect(apNames.size).toBeGreaterThanOrEqual(5);

    for (const name of apNames) {
      expect(name).toMatch(/^(ap-|activepieces-)/);
    }

    if (saas.status === 0 && saas.stdout.trim() !== '') {
      const saasContainers = JSON.parse(saas.stdout) as Record<string, { Name: string }>;
      for (const entry of Object.values(saasContainers)) {
        expect(
          apNames.has(entry.Name),
          `${entry.Name} must not join the Activepieces network`,
        ).toBe(false);
      }
    }
  });

  it('P2-ARC-004 no Activepieces container carries a SaaS credential', () => {
    const saasEnv = fs.readFileSync(repoPath('.env'), 'utf8');
    const saasSecrets = [
      /^SAAS_APP_PASSWORD=(.*)$/m,
      /^SAAS_MIGRATOR_PASSWORD=(.*)$/m,
      /^SAAS_REDIS_PASSWORD=(.*)$/m,
      /^STORAGE_SECRET_ACCESS_KEY=(.*)$/m,
    ]
      .map((pattern) => pattern.exec(saasEnv)?.[1]?.trim() ?? '')
      .filter((value) => value.length >= 8 && !value.includes('CHANGE_ME'));

    expect(
      saasSecrets.length,
      'the SaaS .env must expose the credentials to compare against',
    ).toBeGreaterThan(0);

    for (const container of ['ap-app', 'activepieces-worker-1']) {
      const configuration = inspect(container) as { Config?: { Env?: string[] } };
      const environment = (configuration.Config?.Env ?? []).join('\n');
      for (const secret of saasSecrets) {
        expect(environment, `${container} must not receive a SaaS credential`).not.toContain(
          secret,
        );
      }
    }
  });

  it('P2-ARC-004 the database superuser password never reaches an Activepieces container', () => {
    const superuserPassword = envValue('AP_POSTGRES_SUPERUSER_PASSWORD');
    expect(superuserPassword.length).toBeGreaterThan(16);

    for (const container of ['ap-app', 'activepieces-worker-1']) {
      const configuration = inspect(container) as { Config?: { Env?: string[] } };
      expect((configuration.Config?.Env ?? []).join('\n')).not.toContain(superuserPassword);
    }
  });

  it('P2-ARC-009 the app and worker report the same release', async () => {
    const token = await operatorToken();
    const flags = await api('GET', '/flags', { token });
    const version = (flags.body as { CURRENT_VERSION?: string }).CURRENT_VERSION;

    expect(version).toBe('0.95.0');
    expect(inspectField('activepieces-worker-1', '{{.Config.Image}}')).toBe(APP_IMAGE);
  });
});

describe('runtime hardening (P2-SEC)', () => {
  it('P2-SEC-013 the worker is not privileged and cannot gain privileges', () => {
    for (const container of ['ap-app', 'activepieces-worker-1', 'ap-postgres', 'ap-redis']) {
      expect(inspectField(container, '{{.HostConfig.Privileged}}')).toBe('false');
      expect(inspectField(container, '{{json .HostConfig.SecurityOpt}}')).toContain(
        'no-new-privileges',
      );
    }
  });

  it('P2-SEC-014 no Activepieces container has the Docker socket mounted', () => {
    for (const container of ['ap-app', 'activepieces-worker-1', 'ap-postgres', 'ap-redis']) {
      const mounts = inspectField(container, '{{json .Mounts}}');

      expect(mounts).not.toContain('docker.sock');
      expect(mounts).not.toContain('/var/run/docker');
    }
  });

  it('P2-SEC-015 the worker does not publish any port', () => {
    const ports = inspectField('activepieces-worker-1', '{{json .HostConfig.PortBindings}}');

    expect(['null', '{}']).toContain(ports);
  });
});

describe('operations (P2-OPS)', () => {
  it('P2-OPS-001 both the app and the worker write logs', () => {
    expect(logs('ap-app').length).toBeGreaterThan(200);
    expect(logs('activepieces-worker-1').length).toBeGreaterThan(200);
  });

  it('P2-OPS-002 the worker log records the effective execution settings', () => {
    const workerLog = logs('activepieces-worker-1');

    expect(workerLog).toContain('Worker started, polling for jobs');
    expect(workerLog).toContain('SANDBOX_CODE_ONLY');
    expect(workerLog).toContain('"concurrency":1');
  });

  it('P2-OPS-004 no secret value appears in the container logs', () => {
    const values = secrets();
    expect(values.length).toBeGreaterThanOrEqual(5);

    for (const container of ['ap-app', 'activepieces-worker-1']) {
      const containerLog = logs(container);
      for (const secret of values) {
        expect(containerLog, `${container} logs must not contain a secret value`).not.toContain(
          secret,
        );
      }
    }
  });

  it('P2-OPS-005 log rotation is bounded so logs cannot fill the disk', () => {
    const composeText = fs.readFileSync(repoPath('infra/activepieces/compose.yaml'), 'utf8');

    expect(composeText).toContain("max-size: '10m'");
    expect(composeText).toContain("max-file: '3'");
  });
});

afterAll(() => {
  // Nothing to clean up: every test observes the long-lived stack.
});
