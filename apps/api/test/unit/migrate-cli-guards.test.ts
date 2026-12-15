import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The migration CLI's guardrails are the reason a bad release cannot rewrite a
 * production schema. They run *before* any connection is opened, so they can be
 * proven without a database — and this suite proves exactly that, including the
 * order (a production run without the flag must not even print a target).
 *
 * `apps/api/src/database/cli/migrate.ts` is spawned as a real child process, not
 * imported, because its exit code and its stdout/stderr are the observable
 * behaviour an operator depends on.
 */
const apiRoot = path.resolve(__dirname, '..', '..');
const cliPath = path.join(apiRoot, 'src', 'database', 'cli', 'migrate.ts');

interface CliResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[], env: NodeJS.ProcessEnv = {}): CliResult {
  const result = spawnSync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
    cwd: apiRoot,
    encoding: 'utf8',
    timeout: 90_000,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      // Empty values are present-but-blank, which the CLI treats as unset and
      // which `process.loadEnvFile` will not overwrite from the developer's .env.
      MIGRATION_DATABASE_URL: '',
      DATABASE_URL: '',
      ...env,
    },
  });

  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

describe('migration CLI guardrails (P1-DB)', () => {
  it('P1-DB-120 a production run without --allow-production is refused before connecting', () => {
    const result = runCli(['up'], {
      NODE_ENV: 'production',
      MIGRATION_DATABASE_URL:
        'postgres://saas_migrator:production_secret@db.example.test:5432/saas',
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--allow-production');
    expect(result.stderr).toContain('backup');
    // The refusal happens before the connection string is read, so no target is
    // ever printed — proof the flag is a gate, not a warning after the fact.
    expect(result.stdout).not.toContain('Target:');
    expect(`${result.stdout}${result.stderr}`).not.toContain('production_secret');
  });

  it('P1-DB-121 an unknown command is refused with the valid commands named', () => {
    const result = runCli(['down']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('Unknown command');
    expect(result.stderr).toContain('"up"');
    expect(result.stderr).toContain('"status"');
    expect(result.stdout).not.toContain('Target:');
  });

  it('P1-DB-122 a run with no connection URL fails without inventing a default', () => {
    const result = runCli(['up']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MIGRATION_DATABASE_URL');
    expect(result.stderr).toContain('DATABASE_URL');
    expect(result.stdout).not.toContain('Target:');
  });

  it('P1-DB-123 the target is printed masked and the password never appears', () => {
    const result = runCli(['status'], {
      MIGRATION_DATABASE_URL: 'postgres://saas_migrator:sup3rs3cret@127.0.0.1:1/checkdb',
    });

    const combined = `${result.stdout}${result.stderr}`;
    expect(result.status).not.toBe(0);
    // The masked form keeps host, port, and database, and drops the credentials.
    expect(result.stdout).toContain('Target: postgres://127.0.0.1:1/checkdb');
    expect(combined).not.toContain('sup3rs3cret');
    expect(combined).not.toContain('saas_migrator:sup3rs3cret');
  });

  it('P1-DB-124 falling back to the runtime URL is announced, not silent', () => {
    const result = runCli(['status'], {
      DATABASE_URL: 'postgres://saas_app:app_password@127.0.0.1:1/checkdb',
    });

    const combined = `${result.stdout}${result.stderr}`;
    expect(result.stderr).toContain('falling back to DATABASE_URL');
    expect(result.stderr).toContain('runtime role should not own schema');
    expect(combined).not.toContain('app_password');
    expect(result.status).not.toBe(0);
  });
});
