import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Repository-level test helpers.
 *
 * These tests run from the repository root (`pnpm test:repo`) and inspect the
 * real files, scripts, and workflows that ship with Phase 1. They exist because
 * a claim such as "local infrastructure is pinned" or "CI blocks mandatory
 * failures" must be checked against the committed configuration, not trusted.
 */
export const repoRoot = path.resolve(__dirname, '..', '..');

export function repoPath(relativePath: string): string {
  return path.join(repoRoot, relativePath);
}

export function exists(relativePath: string): boolean {
  return fs.existsSync(repoPath(relativePath));
}

export function readFile(relativePath: string): string {
  return fs.readFileSync(repoPath(relativePath), 'utf8');
}

export function readJson<T = Record<string, unknown>>(relativePath: string): T {
  return JSON.parse(readFile(relativePath)) as T;
}

export function listFiles(relativeDir: string): string[] {
  const absolute = repoPath(relativeDir);
  if (!fs.existsSync(absolute)) {
    return [];
  }
  return fs.readdirSync(absolute, { withFileTypes: true }).map((entry) => entry.name);
}

export function walk(relativeDir: string, extensionFilter?: readonly string[]): string[] {
  const absolute = repoPath(relativeDir);
  const collected: string[] = [];

  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.next') {
        continue;
      }
      const absoluteEntry = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(absoluteEntry);
      } else if (
        extensionFilter === undefined ||
        extensionFilter.some((extension) => entry.name.endsWith(extension))
      ) {
        collected.push(path.relative(repoRoot, absoluteEntry).replaceAll('\\', '/'));
      }
    }
  };

  if (fs.existsSync(absolute)) {
    visit(absolute);
  }
  return collected;
}

/** Runs a command and captures output without throwing on a non-zero exit. */
export interface CommandResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Quotes one argument for `cmd.exe`.
 *
 * The Windows shell is needed to resolve the `pnpm`/`docker` launchers, but a
 * shell joins its arguments into a single command line, so each argument is
 * quoted here instead of relying on Node's deprecated implicit concatenation.
 */
function quoteForWindowsShell(part: string): string {
  if (part === '') {
    return '""';
  }
  return /[\s"&|<>^]/.test(part) ? `"${part.replaceAll('"', '""')}"` : part;
}

export function run(
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): CommandResult {
  const useShell = process.platform === 'win32';
  // On Windows, hand the shell one already-quoted command line; elsewhere spawn
  // the binary directly with an argument vector (no shell, no quoting issues).
  const file = useShell ? [command, ...args].map(quoteForWindowsShell).join(' ') : command;
  const spawnArgs = useShell ? [] : args;

  const result = spawnSync(file, spawnArgs, {
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? process.env,
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 120_000,
    shell: useShell,
  }) as { status: number | null; stdout: string | null; stderr: string | null; error?: Error };

  if (result.error !== undefined) {
    return {
      status: -1,
      stdout: result.stdout ?? '',
      stderr: `${result.stderr ?? ''}${result.error.message}`,
    };
  }

  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}
