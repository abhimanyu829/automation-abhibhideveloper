import fs from 'node:fs';
import path from 'node:path';

const ROOT_MARKER = 'pnpm-workspace.yaml';
const MAX_ASCENT = 12;

/**
 * Walks upward from `startDir` looking for the repository root marker.
 *
 * Returns the resolved start directory when no marker is found (for example
 * inside a slim runtime container), so callers must treat the result as a hint
 * rather than a guarantee.
 */
export function findRepoRoot(startDir: string): string {
  let current = path.resolve(startDir);
  for (let depth = 0; depth < MAX_ASCENT; depth += 1) {
    if (fs.existsSync(path.join(current, ROOT_MARKER))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return path.resolve(startDir);
}

/**
 * Loads local environment files into `process.env` without ever overwriting a
 * value that is already present (so real environment/secret-manager values win
 * over developer convenience files).
 *
 * Uses Node's built-in `process.loadEnvFile`, so no dotenv dependency is needed.
 * Missing files are not an error: staging/production supply environment
 * variables directly.
 *
 * @returns the absolute paths that were actually loaded, in precedence order.
 */
export function loadEnvironmentFiles(
  startDirs: readonly string[] = [process.cwd(), __dirname],
): string[] {
  const loaded: string[] = [];
  const candidateRoots = startDirs.map((dir) => findRepoRoot(dir));
  // `.env.local` first so developer overrides take precedence over `.env`.
  const fileNames = ['.env.local', '.env'];

  for (const root of candidateRoots) {
    for (const fileName of fileNames) {
      const candidate = path.join(root, fileName);
      if (!fs.existsSync(candidate)) {
        continue;
      }
      try {
        process.loadEnvFile(candidate);
        loaded.push(candidate);
      } catch {
        // A malformed env file must not crash the process before configuration
        // validation can report a precise, actionable error.
        loaded.push(`${candidate} (failed to parse)`);
      }
    }
    if (loaded.length > 0) {
      break;
    }
  }

  return loaded;
}
