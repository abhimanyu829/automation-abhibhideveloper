import { DEPENDENCY_NAMES, type DependencyName } from '@saas/contracts';
import { ValidationFailedError } from '../common/errors/validation-failed.error';

/** Message shown when a caller names an unknown dependency. */
const DEPS_HINT = `must be a comma-separated subset of: ${DEPENDENCY_NAMES.join(', ')}`;

/**
 * Parses the optional `deps` filter for the readiness endpoint.
 *
 * Hand-rolled (rather than schema-driven) so validation errors carry a precise,
 * stable message and the accepted set is derived from the shared contract list —
 * adding a dependency automatically makes it selectable here.
 *
 * @throws {ValidationFailedError} when an unknown dependency name is requested.
 */
export function parseReadinessQuery(query: unknown): readonly DependencyName[] {
  if (typeof query !== 'object' || query === null) {
    return DEPENDENCY_NAMES;
  }

  const rawDeps = (query as { deps?: unknown }).deps;
  if (rawDeps === undefined) {
    return DEPENDENCY_NAMES;
  }
  if (typeof rawDeps !== 'string') {
    throw new ValidationFailedError([{ path: 'deps', message: DEPS_HINT }]);
  }
  if (rawDeps.length > 200) {
    throw new ValidationFailedError([
      { path: 'deps', message: 'must be at most 200 characters long' },
    ]);
  }
  if (rawDeps.trim() === '') {
    return DEPENDENCY_NAMES;
  }

  const requested = new Set<DependencyName>();
  for (const token of rawDeps.split(',')) {
    const name = token.trim().toLowerCase();
    if (name === '') {
      continue;
    }
    if (!(DEPENDENCY_NAMES as readonly string[]).includes(name)) {
      throw new ValidationFailedError([{ path: 'deps', message: DEPS_HINT }]);
    }
    requested.add(name as DependencyName);
  }

  if (requested.size === 0) {
    return DEPENDENCY_NAMES;
  }

  // Preserve the canonical dependency order for stable output and caching.
  return DEPENDENCY_NAMES.filter((name) => requested.has(name));
}
