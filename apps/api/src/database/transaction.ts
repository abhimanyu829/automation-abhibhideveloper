import type { PoolClient, QueryResult, QueryResultRow } from 'pg';

/**
 * Tenant-scoped database access.
 *
 * Every tenant-owned table in this database has row-level security enabled and forced
 * (migration 0004), and the policies read two transaction-local settings. This module is
 * the only place those settings are written, so the rule has one implementation:
 *
 *   1. begin a transaction;
 *   2. write the caller's verified identity into `app.user_id` / `app.tenant_id` with
 *      `set_config(..., is_local => true)`;
 *   3. read both values back and compare — if the context did not land, abort before any
 *      business statement runs;
 *   4. run the caller's work on the same client;
 *   5. commit, or roll back on any error.
 *
 * Because the settings are transaction-local, a pooled connection cannot carry one
 * request's tenant into the next. Nothing here ever uses a session-level setting: that is
 * precisely the leak RLS-181 exists to catch.
 */

/** Settings names. Exported so the policies in SQL and the tests share one spelling. */
export const SCOPE_SETTING_KEYS = {
  userId: 'app.user_id',
  tenantId: 'app.tenant_id',
} as const;

/**
 * The verified identity a transaction runs as.
 *
 * `tenantId` is null for operations that are not tenant-scoped (sign-up, session
 * validation, account settings viewed before a tenant is chosen). It is never a value the
 * client supplied: services construct it only after checking membership.
 */
export interface RequestScope {
  readonly userId: string;
  readonly tenantId: string | null;
}

/** Raised when the transaction context could not be established. Always fail closed. */
export class ScopeContextError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeContextError';
  }
}

/** A query runner bound to one transaction. Handed to services instead of the pool. */
export interface Transaction {
  query<T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>>;
  readonly scope: RequestScope | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

async function applyScope(client: PoolClient, scope: RequestScope | null): Promise<void> {
  const userId = scope?.userId ?? '';
  const tenantId = scope?.tenantId ?? '';
  // Both keys are always written, including as empty strings: a leftover session-level
  // value must never survive as an implicit default.
  await client.query(`select set_config($1, $2, true), set_config($3, $4, true)`, [
    SCOPE_SETTING_KEYS.userId,
    userId,
    SCOPE_SETTING_KEYS.tenantId,
    tenantId,
  ]);

  const applied = await client.query<{
    user_setting: string | null;
    tenant_setting: string | null;
  }>(
    `select current_setting($1, true) as user_setting, current_setting($2, true) as tenant_setting`,
    [SCOPE_SETTING_KEYS.userId, SCOPE_SETTING_KEYS.tenantId],
  );
  const row = applied.rows[0];
  if (row === undefined) {
    throw new ScopeContextError('database did not report the transaction scope');
  }
  if ((row.user_setting ?? '') !== userId || (row.tenant_setting ?? '') !== tenantId) {
    throw new ScopeContextError('transaction scope was not applied; refusing to run scoped work');
  }
  if (tenantId !== '' && !UUID_PATTERN.test(tenantId)) {
    throw new ScopeContextError('transaction scope is not a valid tenant identifier');
  }
}

/**
 * Runs `work` inside a transaction bound to `scope`.
 *
 * `client` comes from `DatabaseService.connect()`. Ownership of that client stays with the
 * caller: this function always leaves the connection outside a transaction (committed or
 * rolled back), and the caller releases it.
 */
export async function withTransaction<T>(
  client: PoolClient,
  scope: RequestScope | null,
  work: (tx: Transaction) => Promise<T>,
): Promise<T> {
  const tx: Transaction = {
    query: (sql, params) => client.query(sql, params === undefined ? undefined : [...params]),
    scope,
  };

  await client.query('begin');
  try {
    await applyScope(client, scope);
    const result = await work(tx);
    await client.query('commit');
    return result;
  } catch (error) {
    try {
      await client.query('rollback');
    } catch {
      // A failed rollback means the connection is unusable; releasing it below drops it
      // back to the pool only if `pg` considers it healthy, which it will not.
    }
    throw error;
  }
}
