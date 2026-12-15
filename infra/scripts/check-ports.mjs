#!/usr/bin/env node
/**
 * Preflight check for local host ports.
 *
 * A port collision produces a confusing Docker error deep inside a compose run.
 * This check makes the failure explicit and tells the developer exactly what to
 * change (the *_HOST_PORT variables and the matching connection URLs in `.env`).
 *
 * Ports already published by THIS compose project are treated as available, so
 * re-running `pnpm infra:up` against a running stack is not a false alarm.
 */
import net from 'node:net';
import { dockerCapture, loadLocalEnvironment, log, setting, warn } from './lib/common.mjs';

loadLocalEnvironment();

const targets = [
  { name: 'PostgreSQL', env: 'POSTGRES_HOST_PORT', fallback: '55832' },
  { name: 'Redis', env: 'REDIS_HOST_PORT', fallback: '56379' },
  { name: 'Object storage', env: 'STORAGE_HOST_PORT', fallback: '59000' },
];

/** Ports this compose project already publishes. */
function readOwnedPorts() {
  const result = dockerCapture(['compose', 'ps', '--format', 'json'], { encoding: 'utf8' });
  if (result.status !== 0) {
    return new Set();
  }
  const owned = new Set();
  const text = String(result.stdout).trim();
  if (text === '') {
    return owned;
  }

  // Compose emits either a JSON array or one JSON object per line.
  const records = [];
  if (text.startsWith('[')) {
    try {
      records.push(...JSON.parse(text));
    } catch {
      return owned;
    }
  } else {
    for (const line of text.split('\n')) {
      if (line.trim() === '') {
        continue;
      }
      try {
        records.push(JSON.parse(line));
      } catch {
        // Ignore unparsable lines rather than failing the preflight.
      }
    }
  }

  for (const record of records) {
    for (const publisher of record.Publishers ?? []) {
      if (typeof publisher.PublishedPort === 'number') {
        owned.add(publisher.PublishedPort);
      }
    }
  }
  return owned;
}

/** Resolves true when the port can be bound on loopback. */
function isFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen({ port, host: '127.0.0.1', exclusive: true });
  });
}

const ownedPorts = readOwnedPorts();
let blocked = false;

for (const target of targets) {
  const raw = setting(target.env, target.fallback);
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    warn(`error: ${target.env} must be a valid TCP port (received "${raw}")`);
    blocked = true;
    continue;
  }
  if (ownedPorts.has(port)) {
    log(`ours    ${target.name.padEnd(15)} 127.0.0.1:${port} (already published by this stack)`);
    continue;
  }
  const free = await isFree(port);
  if (free) {
    log(`ok      ${target.name.padEnd(15)} 127.0.0.1:${port}`);
  } else {
    warn(
      `blocked ${target.name.padEnd(15)} 127.0.0.1:${port} is already in use by another process`,
    );
    blocked = true;
  }
}

if (blocked) {
  warn('');
  warn('One or more local ports are unavailable. Either stop the conflicting process,');
  warn('or set different host ports in `.env` (POSTGRES_HOST_PORT, REDIS_HOST_PORT,');
  warn('STORAGE_HOST_PORT) and update DATABASE_URL, MIGRATION_DATABASE_URL, REDIS_URL,');
  warn('and STORAGE_ENDPOINT to match.');
  process.exit(1);
}

log('');
log('All local ports are available.');
