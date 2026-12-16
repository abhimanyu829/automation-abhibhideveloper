import { SLUG_MAX_LENGTH, SLUG_MIN_LENGTH, SLUG_PATTERN } from '@saas/contracts';

/**
 * Slug derivation.
 *
 * A slug is the human-readable, URL-safe handle for a tenant or a workspace. It is
 * *derived* from the name rather than accepted from the client on creation, for two
 * reasons that are worth stating:
 *
 *  1. `tenants.slug` is globally unique and `workspaces` carries `unique (tenant_id, slug)`.
 *     A client that supplies the slug has to be told "that one is taken", which is an
 *     existence oracle: it lets anybody probe whether a competitor's slug exists on this
 *     platform. Deriving and disambiguating server-side answers with a created resource
 *     instead, and reveals nothing about other tenants.
 *  2. The name is the thing the user typed. Deriving from it means the slug they see is the
 *     name they recognise, not a second decision they had to make.
 *
 * Uniqueness itself is *not* decided here: this module never queries the database. The
 * database's unique index is the authority (rule: a duplicate insert raises `23505`, it does
 * not silently no-op), and the service retries with a disambiguated candidate when it does.
 * Keeping the check in the index means two concurrent creations cannot both believe a slug
 * is free.
 *
 * Everything here is pure and total, so the shape rules can be unit tested without a
 * database, a request, or a clock.
 */

/** The longest base slug, leaving room for a `-` plus up to 15 characters of disambiguator. */
export const SLUG_BASE_MAX_LENGTH = 47;

/** Longest disambiguator appended to a taken base. `SLUG_BASE_MAX_LENGTH + 1 + 15 = 63`. */
export const SLUG_DISAMBIGUATOR_MAX_LENGTH = 15;

/** True when `value` is exactly the shape the database accepts. */
export function isSlug(value: string): boolean {
  return (
    SLUG_PATTERN.test(value) && value.length >= SLUG_MIN_LENGTH && value.length <= SLUG_MAX_LENGTH
  );
}

/**
 * Derives a slug from a name.
 *
 * The transformation is deliberately conservative: Unicode is decomposed and combining marks
 * dropped so `Über` becomes `uber` rather than `ber`; everything that is not a lowercase
 * ASCII letter or digit becomes a single dash; leading and trailing dashes go.
 *
 * `fallback` is returned when the name contains nothing usable (`"!!!"`, or a name in a
 * script this transform cannot map). A caller must pass a word that is itself a valid slug —
 * `tenant` or `workspace` — so the guaranteed-valid property below holds.
 *
 * The result always satisfies the database's `slug_shape` constraint: it starts with a letter
 * or digit, contains only `[a-z0-9-]`, is at least two characters and at most
 * `SLUG_BASE_MAX_LENGTH` long.
 */
export function deriveSlug(name: string, fallback: 'tenant' | 'workspace'): string {
  const folded = name
    .normalize('NFKD')
    // Combining marks, so `é` and `e` produce the same slug instead of `e` and nothing.
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase();

  const base = folded
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+/u, '')
    .replace(/-+$/u, '')
    .slice(0, SLUG_BASE_MAX_LENGTH)
    // Truncation can leave a trailing dash, which the shape rule forbids.
    .replace(/-+$/u, '');

  if (base.length < SLUG_MIN_LENGTH) {
    return fallback;
  }
  return base;
}

/**
 * Appends a disambiguator to a base slug.
 *
 * Called only after the database reported that the base is taken. The result is truncated so
 * a maximum-length base plus the suffix still fits the column's shape rule; the suffix is
 * therefore never silently dropped.
 */
export function withDisambiguator(base: string, disambiguator: string): string {
  const suffix = disambiguator
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '')
    .slice(0, SLUG_DISAMBIGUATOR_MAX_LENGTH);
  if (suffix.length === 0) {
    // Programming error, not a client error: the caller asked for a disambiguation and
    // supplied nothing that survives normalisation. Throwing keeps a silent duplicate-slug
    // retry (which would loop until the attempts were exhausted) from being the failure mode.
    throw new TypeError('a slug disambiguator needs at least one letter or digit');
  }
  const room = SLUG_MAX_LENGTH - suffix.length - 1;
  const head = base.slice(0, room).replace(/-+$/u, '');
  // `head` cannot fall below the minimum because `base` is at least two characters and the
  // room is always at least `SLUG_MAX_LENGTH - 15 - 1 = 47`.
  return `${head}-${suffix}`;
}

/**
 * Normalises a client-supplied slug into the stored form.
 *
 * The contract schema already lower-cases and trims; this repeats the rule where the value
 * is written so a caller reaching the service directly (a test, a future job) cannot store a
 * form the database constraint would reject with an opaque `23514`.
 */
export function normalizeSlug(value: string): string {
  return value.trim().toLowerCase();
}
