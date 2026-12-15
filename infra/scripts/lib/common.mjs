import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** Repository root, resolved from this file's location (infra/scripts/lib). */
export const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');

export function log(message) {
  process.stdout.write(`${message}\n`);
}

export function warn(message) {
  process.stderr.write(`${message}\n`);
}

/** Prints an error and exits with a non-zero status so scripts compose in CI. */
export function fail(message, exitCode = 1) {
  warn(`error: ${message}`);
  process.exit(exitCode);
}

/**
 * Parses an env file into process.env without overwriting existing values.
 * Values already present in the real environment always win.
 */
export function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return false;
  }
  const contents = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const separator = line.indexOf('=');
    if (separator <= 0) {
      continue;
    }
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
  return true;
}

/** Loads the repository's local environment file, if present. */
export function loadLocalEnvironment() {
  loadEnvFile(path.join(repoRoot, '.env'));
}

export function setting(key, fallback) {
  const value = process.env[key];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

/** Runs docker, streaming output to the console. Throws on non-zero exit. */
export function dockerInherit(args) {
  const result = spawnSync('docker', args, { cwd: repoRoot, stdio: 'inherit' });
  if (result.error !== undefined) {
    fail(`failed to run docker: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`docker ${args.join(' ')} exited with status ${result.status}`, result.status ?? 1);
  }
}

/** Runs docker, capturing stdout/stderr. Never throws; callers inspect status. */
export function dockerCapture(args, options = {}) {
  const result = spawnSync('docker', args, {
    cwd: repoRoot,
    input: options.input,
    encoding: options.encoding === 'utf8' ? 'utf8' : undefined,
    maxBuffer: options.maxBuffer ?? 1024 * 1024 * 512,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (result.error !== undefined) {
    return { status: null, stdout: '', stderr: result.error.message, error: result.error };
  }
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: options.encoding === 'utf8' ? String(result.stderr) : Buffer.from(result.stderr ?? ''),
  };
}

/** Runs a command inside a running compose service. */
export function composeExec(service, command, options = {}) {
  return dockerCapture(['compose', 'exec', '-T', service, ...command], options);
}
