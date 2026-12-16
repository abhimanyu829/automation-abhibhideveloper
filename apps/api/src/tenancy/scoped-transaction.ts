import type { DatabaseService } from '../database/database.service';
import { withTransaction, type RequestScope, type Transaction } from '../database/transaction';
import { TenancyUnavailableError, type TenancyStoreReason } from './tenancy.errors';

/**
 * The two database rules this slice has to hold, in one place.
 *
 * The rules themselves live in `database/transaction.ts` and `migrations/0004`; this module is
 * only about *applying* them correctly from a service, so the tenancy services do not each
 * grow their own version of a connect/release or a `rowCount` check.
 */

/**
 * Runs `work` in a transaction bound to `scope`.
 *
 * `withTransaction` is the only supported way to touch a tenant-owned table: it writes the
 * transaction-local context, reads it back and aborts if it did not land. The client is taken
 * from the pool here and always released — a leaked client would exhaust the pool under load
 * long before it produced a visible error.
 */
export async function runScoped<T>(
  database: DatabaseService,
  scope: RequestScope,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const client = await database.connect();
  try {
    return await withTransaction(client, scope, work);
  } finally {
    client.release();
  }
}

/**
 * Translates "the write did not land" into a typed refusal.
 *
 * Under `FORCE ROW LEVEL SECURITY` a statement with no permissive policy affects zero rows
 * instead of raising: an insert is refused as `rowCount 0`, an update as `rowCount 0` too.
 * That silence is the trap this helper exists to close — a service that ignored `rowCount`
 * would report success for a write the database dropped. Every tenant-owned insert and update
 * in this slice passes through here (hard constraint #2 of the slice).
 */
export function assertRowWritten(
  rowCount: number | null | undefined,
  reason: TenancyStoreReason,
): void {
  if ((rowCount ?? 0) !== 1) {
    throw new TenancyUnavailableError(reason);
  }
}

/** The parts of a `pg` error this slice inspects. Structural, so nothing is cast to `any`. */
interface PgErrorShape {
  readonly code?: unknown;
  readonly constraint?: unknown;
}

function pgError(error: unknown): PgErrorShape | null {
  return typeof error === 'object' && error !== null ? (error as PgErrorShape) : null;
}

/**
 * True when the statement failed because a unique index already holds that key.
 *
 * The unique index is the *authority* on slug and membership uniqueness: checking first with a
 * `select` is a time-of-check/time-of-use race, and under RLS a `select` of somebody else's row
 * would not even see the conflict. A plain insert raises `23505` regardless of row visibility,
 * so the constraint reports the collision reliably and cheaply.
 *
 * `constraint` is matched by name where one is given, because a table can carry several unique
 * indexes and only one of them means "this slug is taken".
 */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  const record = pgError(error);
  if (record === null || record.code !== '23505') {
    return false;
  }
  if (constraint === undefined) {
    return true;
  }
  return record.constraint === constraint;
}
