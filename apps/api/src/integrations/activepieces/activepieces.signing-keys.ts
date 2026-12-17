import { Inject, Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { DatabaseService } from '../../database/database.service';

/**
 * Signing-key metadata and secret resolution.
 *
 * The database stores only the key id, the algorithm, the state, and a *reference* to the private
 * key. Nothing here ever reads key material from the database, and nothing here writes it — the
 * resolver is the only path to the actual PEM, and the only implementation provided reads from the
 * process environment so that a developer can run the flow locally. A deployment binds a resolver
 * backed by the approved secret store.
 */

export const SIGNING_KEY_STATES = ['active', 'retired'] as const;
export type SigningKeyState = (typeof SIGNING_KEY_STATES)[number];

export interface SigningKeyRecord {
  readonly kid: string;
  readonly algorithm: string;
  readonly secretRef: string;
  readonly state: SigningKeyState;
  readonly createdAt: Date;
  readonly retiredAt: Date | null;
}

interface SigningKeyRow {
  kid: string;
  algorithm: string;
  secret_ref: string;
  state: SigningKeyState;
  created_at: Date;
  retired_at: Date | null;
}

const SELECT_COLUMNS = 'kid, algorithm, secret_ref, state, created_at, retired_at';

function toRecord(row: SigningKeyRow): SigningKeyRecord {
  return {
    kid: row.kid,
    algorithm: row.algorithm,
    secretRef: row.secret_ref,
    state: row.state,
    createdAt: row.created_at,
    retiredAt: row.retired_at,
  };
}

@Injectable()
export class AutomationSigningKeyStore {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  /** The single active key, or null when none is configured. */
  async activeKey(): Promise<SigningKeyRecord | null> {
    const rows = await this.database.queryRows<SigningKeyRow>(
      `select ${SELECT_COLUMNS} from automation_signing_keys where state = 'active'`,
    );
    if (rows.length > 1) {
      // The partial unique index makes this unreachable; failing loudly beats signing with an
      // arbitrary key if the constraint is ever dropped.
      throw new Error('more than one active signing key is present');
    }
    const row = rows[0];
    return row === undefined ? null : toRecord(row);
  }

  async getByKid(kid: string): Promise<SigningKeyRecord | null> {
    const rows = await this.database.queryRows<SigningKeyRow>(
      `select ${SELECT_COLUMNS} from automation_signing_keys where kid = $1`,
      [kid],
    );
    const row = rows[0];
    return row === undefined ? null : toRecord(row);
  }

  /** Newest first, bounded: this is an operator-facing diagnostic, not a history browser. */
  async list(limit = 20): Promise<readonly SigningKeyRecord[]> {
    const bounded = Math.min(Math.max(limit, 1), 100);
    const rows = await this.database.queryRows<SigningKeyRow>(
      `select ${SELECT_COLUMNS} from automation_signing_keys order by created_at desc, kid asc limit $1`,
      [bounded],
    );
    return rows.map(toRecord);
  }

  /**
   * Retires the active key (if any) and activates a new one in a single transaction.
   *
   * Doing both in one transaction is what makes rotation safe: the partial unique index would reject
   * two active keys, so a code path that activates first and retires second cannot exist.
   */
  async rotateTo(input: { readonly kid: string; readonly secretRef: string }): Promise<{
    readonly active: SigningKeyRecord;
    readonly retiredKid: string | null;
  }> {
    const client = await this.database.connect();
    try {
      await client.query('begin');
      const retired = await client.query<{ kid: string }>(
        `update automation_signing_keys
            set state = 'retired', retired_at = now()
          where state = 'active'
          returning kid`,
      );
      const inserted = await client.query<SigningKeyRow>(
        `insert into automation_signing_keys (kid, secret_ref, state)
         values ($1, $2, 'active')
         returning ${SELECT_COLUMNS}`,
        [input.kid, input.secretRef],
      );
      await client.query('commit');
      const row = inserted.rows[0];
      if (row === undefined) {
        throw new Error('rotation inserted no key');
      }
      return { active: toRecord(row), retiredKid: retired.rows[0]?.kid ?? null };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Emergency revocation: retires a key without activating a replacement.
   *
   * Returns false when the key was already retired, so the caller can distinguish "revoked now" from
   * "nothing to revoke" without inspecting state itself.
   */
  async retire(kid: string): Promise<boolean> {
    const result = await this.database.query(
      `update automation_signing_keys
          set state = 'retired', retired_at = now()
        where kid = $1 and state = 'active'`,
      [kid],
    );
    return (result.rowCount ?? 0) > 0;
  }
}

async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query('rollback');
  } catch {
    // The original failure is the one worth reporting; a failed rollback on a dead connection does
    // not add information and must not mask it.
  }
}

/**
 * Resolves a secret reference to private key material.
 *
 * An interface, not a function, so a deployment can bind a secret-manager implementation without
 * this module depending on one.
 */
export interface SigningKeySecretResolver {
  resolve(secretRef: string): Promise<string | null>;
}

/**
 * Development and single-process default: an environment variable whose *name* is the reference.
 *
 * Only names that look like environment variables are honoured, so a reference such as
 * `vault://prod/ap/embed-signing` fails closed here instead of being silently looked up as a
 * malformed variable name.
 */
@Injectable()
export class EnvironmentSigningKeyResolver implements SigningKeySecretResolver {
  async resolve(secretRef: string): Promise<string | null> {
    if (!/^[A-Z][A-Z0-9_]{2,127}$/u.test(secretRef)) {
      return null;
    }
    const value = process.env[secretRef];
    return value === undefined || value.trim().length === 0 ? null : value;
  }
}
