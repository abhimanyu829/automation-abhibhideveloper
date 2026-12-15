#!/usr/bin/env node
/**
 * Destroys the local development stack AND its data volumes.
 *
 * Deliberately refuses to run without `--yes`, because this is the only command
 * in the repository that deletes data. A normal `pnpm infra:down` keeps volumes.
 */
import { parseArgs } from 'node:util';
import { dockerInherit, log, warn } from './lib/common.mjs';

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { yes: { type: 'boolean', default: false } },
  allowPositionals: true,
});

if (values.yes !== true) {
  warn('Refusing to reset local infrastructure without confirmation.');
  warn('');
  warn('This command will PERMANENTLY DELETE:');
  warn('  * the local PostgreSQL database and every row in it');
  warn('  * the local Redis data volume');
  warn('  * every object in the local object-storage volume');
  warn('');
  warn('Re-run with:  pnpm infra:reset -- --yes');
  process.exit(1);
}

log('Stopping services and deleting local data volumes...');
dockerInherit(['compose', 'down', '--volumes', '--remove-orphans']);
log('Local infrastructure reset. Re-create it with: pnpm infra:up && pnpm db:migrate');
