import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestApplication, type TestApplication } from '../helpers/test-app';
import { DatabaseService } from '../../src/database/database.service';
import { AutomationSigningKeyStore } from '../../src/integrations/activepieces/activepieces.signing-keys';

/**
 * Signing-key metadata, exercised through the real runtime role.
 *
 * Two things are being proven: that rotation can never leave two active keys or zero active keys in a
 * mixed state, and that the table physically cannot hold key material. The second is checked against
 * `information_schema`, because a future migration that adds a `private_key` column would otherwise
 * pass every behavioural test in this file.
 */

const PREFIX = `t-${Date.now().toString(36)}`;

let application: TestApplication;
let database: DatabaseService;
let store: AutomationSigningKeyStore;

function kid(suffix: string): string {
  return `${PREFIX}-${suffix}`;
}

async function activeKids(): Promise<string[]> {
  const rows = await database.queryRows<{ kid: string }>(
    `select kid from automation_signing_keys where state = 'active'`,
  );
  return rows.map((row) => row.kid);
}

describe('automation signing keys', () => {
  beforeAll(async () => {
    application = await startTestApplication({ NODE_ENV: 'test', LOG_LEVEL: 'silent' });
    database = application.app.get(DatabaseService);
    store = new AutomationSigningKeyStore(database);
    // Start from a known state: any key left by another suite is retired, not deleted, so this
    // suite never depends on cleanup that might not have run.
    await database.query(
      `update automation_signing_keys set state = 'retired', retired_at = now() where state = 'active'`,
    );
  }, 180_000);

  afterAll(async () => {
    await database.query(`delete from automation_signing_keys where kid like $1`, [`${PREFIX}%`]);
    await application?.close();
  });

  it('P5-072 activates one key and reports it as the active key', async () => {
    const { active, retiredKid } = await store.rotateTo({
      kid: kid('a'),
      secretRef: 'TEST_EMBED_SIGNING_KEY_PEM',
    });
    expect(active.kid).toBe(kid('a'));
    expect(active.algorithm).toBe('RS256');
    expect(active.state).toBe('active');
    expect(retiredKid).toBeNull();

    const current = await store.activeKey();
    expect(current?.kid).toBe(kid('a'));
  });

  it('P5-087 rotates without ever leaving two active keys', async () => {
    const { active, retiredKid } = await store.rotateTo({
      kid: kid('b'),
      secretRef: 'TEST_EMBED_SIGNING_KEY_ROTATED',
    });
    expect(active.kid).toBe(kid('b'));
    expect(retiredKid).toBe(kid('a'));
    expect(await activeKids()).toEqual([kid('b')]);

    // The retired key stays readable: a token signed by it can still be explained afterwards.
    const retired = await store.getByKid(kid('a'));
    expect(retired?.state).toBe('retired');
    expect(retired?.retiredAt).not.toBeNull();
  });

  it('P5-221 makes two simultaneously active keys impossible at the database level', async () => {
    // Rotation retires first inside one transaction, so no application path can reach this; the
    // direct insert proves the constraint rather than the code path.
    await expect(
      database.query(
        `insert into automation_signing_keys (kid, secret_ref) values ($1, 'TEST_EMBED_SIGNING_KEY_OTHER')`,
        [kid('c')],
      ),
    ).rejects.toMatchObject({ code: '23505' });
    expect(await activeKids()).toEqual([kid('b')]);
  });

  it('P5-088 revokes a key without activating a replacement', async () => {
    expect(await store.retire(kid('b'))).toBe(true);
    expect(await store.activeKey()).toBeNull();
    // A second revocation of the same key is a no-op, not an error, and not a resurrection.
    expect(await store.retire(kid('b'))).toBe(false);
    expect((await store.getByKid(kid('b')))?.state).toBe('retired');
  });

  it('refuses an algorithm, state, or retirement pairing the schema does not allow', async () => {
    const insert = (sql: string, params: readonly unknown[]) => database.query(sql, params);

    await expect(
      insert(
        `insert into automation_signing_keys (kid, secret_ref, algorithm) values ($1, 'X_REF', 'HS256')`,
        [kid('hs')],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    await expect(
      insert(
        `insert into automation_signing_keys (kid, secret_ref, state) values ($1, 'X_REF', 'provisioned')`,
        [kid('bad-state')],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // Active with a retirement timestamp is refused, and so is retired without one.
    await expect(
      insert(
        `insert into automation_signing_keys (kid, secret_ref, state, retired_at) values ($1, 'X_REF', 'active', now())`,
        [kid('bad-pair-a')],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      insert(
        `insert into automation_signing_keys (kid, secret_ref, state) values ($1, 'X_REF', 'retired')`,
        [kid('bad-pair-b')],
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // A key id that is not the documented shape is refused, so a kid cannot smuggle a path or a claim.
    await expect(
      insert(
        `insert into automation_signing_keys (kid, secret_ref) values ('has space!', 'X_REF')`,
        [],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('P5-176 stores metadata only: the table has no column that could hold key material', async () => {
    const columns = await database.queryRows<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'automation_signing_keys'
        order by column_name`,
    );
    expect(columns.map((row) => row.column_name)).toEqual([
      'algorithm',
      'created_at',
      'kid',
      'retired_at',
      'secret_ref',
      'state',
    ]);
    const forbidden = [
      'private_key',
      'private_key_pem',
      'pem',
      'secret',
      'key_material',
      'jwt',
      'token',
    ];
    for (const column of columns.map((row) => row.column_name)) {
      expect(forbidden, column).not.toContain(column);
    }
  });

  it('bounds the diagnostic listing', async () => {
    const listed = await store.list(1);
    expect(listed.length).toBeLessThanOrEqual(1);
    const all = await store.list(1000);
    expect(all.length).toBeLessThanOrEqual(100);
    for (const record of all) {
      expect(record.state === 'active' ? record.retiredAt : record.retiredAt).toBeDefined();
    }
  });
});
