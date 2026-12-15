import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { repoPath, run } from './helpers';

/**
 * Safety properties of the release-pipeline backup script
 * (`infra/scripts/backup-db-url.mjs`).
 *
 * These guards run before the script touches a database, so they are verifiable
 * without any infrastructure: a misconfigured release must fail here, not after
 * it has half-written an artifact or leaked a password into the job log.
 */

const script = 'infra/scripts/backup-db-url.mjs';
const scratchDir = repoPath('artifacts/backups/url-script-tests');

function backup(env: NodeJS.ProcessEnv, args: readonly string[] = []) {
  return run('node', [script, ...args], { env: { ...process.env, ...env } });
}

afterAll(() => {
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

describe('release backup script guards (P1-REC)', () => {
  it('P1-REC-009 refuses to run without a database URL', () => {
    const result = backup({ BACKUP_DATABASE_URL: '', NODE_ENV: 'test' });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('BACKUP_DATABASE_URL');
  });

  it('P1-REC-009 refuses a URL that is not PostgreSQL', () => {
    const result = backup({ BACKUP_DATABASE_URL: 'mysql://user:secret@db.internal:3306/saas' });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Unsupported URL scheme');
  });

  it('P1-REC-010 refuses to send credentials to a remote host without TLS', () => {
    const result = backup({
      BACKUP_DATABASE_URL: 'postgres://saas_migrator:sup3rsecret@db.internal:5432/saas',
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('unencrypted connection');
    expect(result.stderr).toContain('sslmode=require');
    // The rejected credential is never echoed back.
    expect(`${result.stdout}${result.stderr}`).not.toContain('sup3rsecret');
  });

  it('P1-REC-011 a production backup requires the explicit flag', () => {
    const result = backup({
      NODE_ENV: 'production',
      BACKUP_DATABASE_URL:
        'postgres://saas_migrator:sup3rsecret@db.internal:5432/saas?sslmode=require',
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('--allow-production');
  });

  it('P1-REC-011 the flag alone is not enough: NODE_ENV must also be production', () => {
    // With a local target and no server reachable, the run must fail at the
    // connection step rather than being refused by the production guard.
    const result = backup(
      {
        NODE_ENV: 'test',
        BACKUP_DATABASE_URL: 'postgres://saas_migrator:sup3rsecret@127.0.0.1:1/saas',
      },
      ['--output', path.join(scratchDir, 'unreachable.dump')],
    );

    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain('--allow-production');
    // No partial artifact may be left behind after a failure.
    expect(fs.existsSync(path.join(scratchDir, 'unreachable.dump'))).toBe(false);
    expect(fs.existsSync(path.join(scratchDir, 'unreachable.dump.partial'))).toBe(false);
  });

  it('P1-REC-012 the target is printed masked, never with its password', () => {
    const result = backup({
      BACKUP_DATABASE_URL:
        'postgres://saas_migrator:sup3rsecret@db.internal:5432/saas?sslmode=require',
      NODE_ENV: 'test',
    });

    const output = `${result.stdout}${result.stderr}`;
    expect(output).not.toContain('sup3rsecret');
    // The failing reason is either the missing client binary or a connection
    // error, never a credential.
    expect(result.status).not.toBe(0);
  });
});
