import { afterAll, describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { repoRoot, run } from '../repo/helpers';

/**
 * Runtime checks against the local Docker Compose stack.
 *
 * Every assertion here observes the real containers started by `pnpm infra:up`.
 * Run that first; CI does it in the `integration` job.
 */

interface ComposePsEntry {
  readonly Service?: string;
  readonly State?: string;
  readonly Health?: string;
  readonly Name?: string;
}

function composePs(): ComposePsEntry[] {
  const result = run('docker', ['compose', 'ps', '--all', '--format', 'json']);
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);

  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith('{'))
    .map((line) => JSON.parse(line) as ComposePsEntry);
}

function publishedPort(service: string, containerPort: number): string {
  const result = run('docker', ['compose', 'port', service, String(containerPort)]);
  expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

const CREATED_AT = new Date().toISOString();
const MARKER_KEY = `phase-1-persistence-${Date.now()}`;

describe('local infrastructure runtime (P1-INF)', () => {
  it('P1-INF-002 all three services are running', () => {
    const services = composePs().map((entry) => entry.Service ?? '');

    expect(services).toEqual(expect.arrayContaining(['postgres', 'redis', 'object-storage']));
    for (const entry of composePs()) {
      expect(entry.State, entry.Service).toBe('running');
    }
  });

  it('P1-INF-003 every service reports healthy, not merely started', () => {
    const healthy = composePs().filter((entry) => entry.Health === 'healthy');
    expect(healthy.map((entry) => entry.Service).sort()).toEqual([
      'object-storage',
      'postgres',
      'redis',
    ]);
  });

  it('P1-INF-004 every published port is bound to 127.0.0.1', () => {
    const expectations: readonly [string, number][] = [
      ['postgres', 5432],
      ['redis', 6379],
      ['object-storage', 10000],
    ];

    for (const [service, containerPort] of expectations) {
      const published = publishedPort(service, containerPort);
      expect(published, service).toMatch(/^127\.0\.0\.1:\d+$/);
      expect(published, service).not.toContain('0.0.0.0');
    }
  });

  it('P1-RED-006 Redis requires a password and refuses an unauthenticated ping', () => {
    const result = run('docker', ['compose', 'exec', '-T', 'redis', 'redis-cli', 'ping']);

    // redis-cli 8.x still exits 0 when the server refuses the command, so the
    // exit code is not the contract. The observable behaviour is: no PONG, and an
    // explicit authentication refusal.
    expect(result.stdout).not.toContain('PONG');
    expect(`${result.stdout}${result.stderr}`).toMatch(/NOAUTH|Authentication required/i);
  });

  it('P1-STO-005 the storage root answers 403 without credentials (private by default)', async () => {
    // A bounded timeout keeps a paused or unreachable engine from stalling the
    // suite for minutes: an unusable dependency must fail fast and be named.
    const response = await fetch('http://127.0.0.1:59000/', {
      signal: AbortSignal.timeout(10_000),
    });
    expect(response.status).toBe(403);
  });

  it('P1-DB-001 the runtime role can connect and read the infrastructure metadata', () => {
    const result = run('docker', [
      'compose',
      'exec',
      '-T',
      'postgres',
      'psql',
      '--username',
      'saas_app',
      '--dbname',
      'saas',
      '--no-psqlrc',
      '--tuples-only',
      '--no-align',
      '--command',
      "select current_user || '|' || (select value from platform_metadata where key = 'schema_bootstrap');",
    ]);

    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout.trim()).toBe('saas_app|phase-1');
  });

  it('P1-INF-006 local data survives a normal stop/start of the stack', () => {
    const insert = run('docker', [
      'compose',
      'exec',
      '-T',
      'postgres',
      'psql',
      '--username',
      'saas_migrator',
      '--dbname',
      'saas',
      '--no-psqlrc',
      '--set',
      'ON_ERROR_STOP=1',
      '--command',
      `insert into platform_metadata (key, value) values ('${MARKER_KEY}', '${CREATED_AT}');`,
    ]);
    expect(insert.status, `${insert.stdout}\n${insert.stderr}`).toBe(0);

    // A normal stop must not remove volumes, and a start must bring the same
    // data directory back (PGDATA is pinned inside the volume).
    const stop = run('docker', ['compose', 'stop', 'postgres'], { timeoutMs: 180_000 });
    expect(stop.status, stop.stderr).toBe(0);

    const up = run('docker', ['compose', 'up', '-d', '--wait', 'postgres'], { timeoutMs: 240_000 });
    expect(up.status, `${up.stdout}\n${up.stderr}`).toBe(0);

    const read = run('docker', [
      'compose',
      'exec',
      '-T',
      'postgres',
      'psql',
      '--username',
      'saas_migrator',
      '--dbname',
      'saas',
      '--no-psqlrc',
      '--tuples-only',
      '--no-align',
      '--command',
      `select value from platform_metadata where key = '${MARKER_KEY}';`,
    ]);

    expect(read.status, read.stderr).toBe(0);
    expect(read.stdout.trim()).toBe(CREATED_AT);
  });

  it('P1-INF-007 a normal stop of the whole stack does not delete persistent data', () => {
    // `docker compose down` removes containers and networks. It must not remove
    // the named volumes, otherwise every coffee break would wipe the database.
    const volumesBefore = run('docker', [
      'volume',
      'ls',
      '--format',
      '{{.Name}}',
      '--filter',
      'name=saas-platform',
    ]);
    expect(volumesBefore.status, volumesBefore.stderr).toBe(0);
    const declared = volumesBefore.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '');
    expect(declared.length).toBeGreaterThanOrEqual(3);

    const down = run('docker', ['compose', 'down'], { timeoutMs: 240_000 });
    expect(down.status, `${down.stdout}\n${down.stderr}`).toBe(0);
    // `down -v` is the destructive variant; the runbook must never use it.
    expect(down.stdout).not.toContain('Volume saas-platform');

    const volumesAfter = run('docker', [
      'volume',
      'ls',
      '--format',
      '{{.Name}}',
      '--filter',
      'name=saas-platform',
    ]);
    expect(volumesAfter.status, volumesAfter.stderr).toBe(0);
    const surviving = volumesAfter.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '');
    expect(surviving).toEqual(declared);

    // Leave the stack running for the suites that follow.
    const back = run('docker', ['compose', 'up', '-d', '--wait'], { timeoutMs: 600_000 });
    expect(back.status, `${back.stdout}\n${back.stderr}`).toBe(0);

    const marker = run('docker', [
      'compose',
      'exec',
      '-T',
      'postgres',
      'psql',
      '--username',
      'saas_migrator',
      '--dbname',
      'saas',
      '--no-psqlrc',
      '--tuples-only',
      '--no-align',
      '--command',
      `select value from platform_metadata where key = '${MARKER_KEY}';`,
    ]);
    expect(marker.status, marker.stderr).toBe(0);
    expect(marker.stdout.trim()).toBe(CREATED_AT);
  });

  it('P1-DB-005 the migration ledger matches the committed files', () => {
    const result = run('docker', [
      'compose',
      'exec',
      '-T',
      'postgres',
      'psql',
      '--username',
      'saas_app',
      '--dbname',
      'saas',
      '--no-psqlrc',
      '--tuples-only',
      '--no-align',
      '--command',
      'select version from schema_migrations order by version;',
    ]);

    expect(result.status, result.stderr).toBe(0);
    const committed = readdirSync(`${repoRoot}/apps/api/migrations`)
      .filter((name) => /^\d{4}_.+\.sql$/.test(name))
      .map((name) => name.slice(0, 4))
      .sort();
    expect(committed.length).toBeGreaterThan(0);
    expect(result.stdout.trim().split(/\r?\n/)).toEqual(committed);
  });
});

afterAll(() => {
  // Leave the local database exactly as it was found.
  run('docker', [
    'compose',
    'exec',
    '-T',
    'postgres',
    'psql',
    '--username',
    'saas_migrator',
    '--dbname',
    'saas',
    '--no-psqlrc',
    '--command',
    `delete from platform_metadata where key = '${MARKER_KEY}';`,
  ]);
});
