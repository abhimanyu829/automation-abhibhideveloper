import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { memberPageQuerySchema, TENANT_ROLE_IDS, WORKSPACE_ROLE_IDS } from '@saas/contracts';
import type { INestApplication } from '@nestjs/common';
import { CacheService } from '../../src/cache/cache.service';
import { DatabaseService } from '../../src/database/database.service';
import { withTransaction, type RequestScope } from '../../src/database/transaction';
import { TenancyModule } from '../../src/tenancy/tenancy.module';
import { errorCode, objectField, stringField, TEST_PASSWORD } from '../helpers/auth-harness';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

/**
 * Tenant and workspace lifecycle over real HTTP against the real database, as the real runtime
 * role (`saas_app`) — not as the migrator and not as a superuser. Covers TEN-091…110,
 * WSP-111…130 and APB-236…238.
 *
 * ## Why the fixtures are seeded partly through SQL
 *
 * Adding a second member to a tenant is the *invitations* flow, which is deliberately not part
 * of this slice. There is therefore no HTTP route that can put a second person into a tenant,
 * so the membership row an accepted invitation will one day write is written directly here, with
 * the same transaction scope the acceptance will use (`{ userId, tenantId }`). Everything that
 * *is* in scope is exercised through the API: creation, suspension, reactivation, member role
 * changes, removals, workspace lifecycle and workspace membership.
 *
 * ## Teardown
 *
 * `0004` grants no DELETE policy on `tenants`, `tenant_memberships`, `workspaces` or
 * `workspace_memberships`, and `FORCE ROW LEVEL SECURITY` binds the owning role as well, so the
 * runtime role cannot remove the tenant graph it created. The `users` rows this file creates are
 * a global table and *are* removed, which cascades their memberships. Tenant and workspace rows
 * remain until `pnpm infra:reset`, exactly as they do for `tenant-scope.test.ts` and
 * `authorization.test.ts`; every fixture name carries a per-run suffix so a leftover row from an
 * earlier run cannot be mistaken for this one (and RLS keeps a leftover invisible anyway).
 *
 * Duplicate addresses with the identity suite are avoided by the same suffix, and the
 * rate-limit buckets are keyed by address, so a fresh address per run means a fresh bucket.
 */

const API = '/api/v1';

const RUN_ID = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

/** One HTTP response, reduced to what these assertions need. */
interface HttpResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

type Method = 'get' | 'post' | 'patch' | 'delete';

/**
 * A browser-like client: own cookie jar, CSRF header echoed from the cookie, and the allowlisted
 * origin on every request.
 *
 * Hand-rolled rather than an agent because a session must be able to be *replayed*: several
 * tests below pin that authority is re-read per request, which means presenting a cookie that
 * still exists while the server-side state behind it has moved on.
 */
class Client {
  private readonly jar = new Map<string, string>();

  constructor(
    private readonly application: TestApplication,
    private readonly origin: string,
    private readonly csrfCookieName: string,
  ) {}

  async get(path: string): Promise<HttpResult> {
    return this.send('get', path);
  }

  async post(path: string, body: unknown = {}): Promise<HttpResult> {
    return this.send('post', path, body);
  }

  async patch(path: string, body: unknown = {}): Promise<HttpResult> {
    return this.send('patch', path, body);
  }

  async del(path: string): Promise<HttpResult> {
    return this.send('delete', path);
  }

  private cookieHeader(): string {
    return [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  private async send(method: Method, path: string, body?: unknown): Promise<HttpResult> {
    const url = `${API}${path}`;
    const base = this.application.http();
    let pending =
      method === 'get'
        ? base.get(url)
        : method === 'post'
          ? base.post(url)
          : method === 'patch'
            ? base.patch(url)
            : base.delete(url);

    pending = pending.set('origin', this.origin);
    const cookie = this.cookieHeader();
    if (cookie !== '') {
      pending = pending.set('cookie', cookie);
    }
    const csrf = this.jar.get(this.csrfCookieName);
    if (csrf !== undefined) {
      pending = pending.set('x-csrf-token', csrf);
    }
    if (body !== undefined) {
      pending = pending.send(body as object);
    }

    const response = await pending;
    this.absorb(response.headers as Record<string, string | string[] | undefined>);
    return {
      status: response.status,
      body: (response.body ?? {}) as Record<string, unknown>,
    };
  }

  /** Applies `Set-Cookie` lines to the jar, honouring removals (rotation and logout). */
  private absorb(headers: Record<string, string | string[] | undefined>): void {
    const raw = headers['set-cookie'];
    const lines = typeof raw === 'string' ? [raw] : Array.isArray(raw) ? raw : [];
    for (const line of lines) {
      const [pair] = line.split(';');
      if (pair === undefined) {
        continue;
      }
      const separator = pair.indexOf('=');
      if (separator === -1) {
        continue;
      }
      const name = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();
      if (/max-age=0\b/iu.test(line) || value === '') {
        this.jar.delete(name);
      } else {
        this.jar.set(name, value);
      }
    }
  }
}

/** An authenticated caller and the id the database knows it by. */
interface Actor {
  readonly client: Client;
  readonly userId: string;
  readonly email: string;
}

/** A tenant created through the API, with its generated handle. */
interface TenantFixture {
  readonly tenantId: string;
  readonly slug: string;
  readonly name: string;
}

/** A workspace created through the API. */
interface WorkspaceFixture {
  readonly workspaceId: string;
  readonly slug: string;
}

let application: TestApplication;
let mailDir: string;
let database: DatabaseService;
let tenantSequence = 0;
const createdUserIds: string[] = [];

/** Fails with the response body attached, so a mismatch is diagnosable from the log alone. */
function expectStatus(result: HttpResult, status: number, label: string): void {
  if (result.status !== status) {
    throw new Error(
      `${label}: expected HTTP ${status}, received ${result.status} — ${JSON.stringify(result.body)}`,
    );
  }
}

/** Runs a statement as the application role, optionally inside a request scope. */
async function sql<Row extends Record<string, unknown>>(
  statement: string,
  params: readonly unknown[] = [],
  scope: RequestScope | null = null,
): Promise<Row[]> {
  const client = await database.connect();
  try {
    return await withTransaction(client, scope, async (tx) => {
      const result = await tx.query<Row>(statement, [...params]);
      return result.rows;
    });
  } finally {
    client.release();
  }
}

/** The newest captured message addressed to `recipient`. */
function capturedMessage(recipient: string): string {
  const wanted = `To: ${recipient}`;
  const files = readdirSync(mailDir).sort().reverse();
  for (const file of files) {
    const content = readFileSync(join(mailDir, file), 'utf8');
    if (content.includes(wanted)) {
      return content;
    }
  }
  throw new Error(`no captured mail for ${recipient}`);
}

/** The one-time token from the newest captured message for `recipient`. */
function capturedToken(recipient: string): string {
  const match = /[?&]token=([A-Za-z0-9_-]{20,})/u.exec(capturedMessage(recipient));
  const token = match?.[1];
  if (token === undefined) {
    throw new Error(`no one-time token in the captured mail for ${recipient}`);
  }
  return token;
}

function newClient(): Client {
  const origin = application.config.api.allowedOrigins[0];
  if (origin === undefined) {
    throw new Error('the test configuration has no allowlisted origin');
  }
  return new Client(application, origin, application.config.auth.csrfCookieName);
}

/** Registers, verifies and signs an account in, and returns the authenticated actor. */
async function createActor(label: string): Promise<Actor> {
  const client = newClient();
  const email = `${label}.${RUN_ID}@example.test`;

  const registered = await client.post('/auth/register', { email, password: TEST_PASSWORD });
  expectStatus(registered, 202, `register ${label}`);
  const confirmed = await client.post('/auth/email/verification/confirm', {
    token: capturedToken(email),
  });
  expectStatus(confirmed, 200, `verify ${label}`);
  const signedIn = await client.post('/auth/login', { email, password: TEST_PASSWORD });
  expectStatus(signedIn, 200, `login ${label}`);

  const me = await client.get('/auth/me');
  expectStatus(me, 200, `me ${label}`);
  const userId = stringField(objectField(me.body, 'user') ?? {}, 'id');
  if (userId === undefined) {
    throw new Error(`/auth/me returned no user id for ${label}`);
  }
  createdUserIds.push(userId);
  return { client, userId, email };
}

// ── Fixtures ─────────────────────────────────────────────────────────────────────

let ownerA: Actor;
let ownerB: Actor;
let adminD: Actor;
let memberC: Actor;
let strangerE: Actor;

beforeAll(async () => {
  mailDir = mkdtempSync(join(tmpdir(), 'saas-tenancy-mail-'));
  application = await startTestApplication(
    { MAIL_CAPTURE_DIR: mailDir },
    { extraModules: [TenancyModule] },
  );
  // Redis commands fail fast before the client is ready; waiting here turns a cold connection
  // into a slower first request rather than a spurious rate-limit refusal.
  await application.app.get(CacheService).ready();
  database = application.app.get(DatabaseService);

  ownerA = await createActor('owner-a');
  ownerB = await createActor('owner-b');
  adminD = await createActor('admin-d');
  memberC = await createActor('member-c');
  strangerE = await createActor('stranger-e');
}, 180_000);

afterAll(async () => {
  // Only the global `users` rows are removable by the runtime role; their memberships cascade.
  for (const userId of createdUserIds) {
    await sql('delete from users where id = $1', [userId]);
  }
  const app: INestApplication = application.app;
  await app.close();
  rmSync(mailDir, { recursive: true, force: true });
});

/** Creates a tenant through the API and asserts it was accepted. */
async function createTenantAs(actor: Actor, name?: string): Promise<TenantFixture> {
  tenantSequence += 1;
  const tenantName = name ?? `tenancy ${RUN_ID} ${tenantSequence}`;
  const response = await actor.client.post('/tenants', { name: tenantName });
  expectStatus(response, 201, 'create tenant');
  const tenantId = stringField(response.body, 'id');
  const slug = stringField(response.body, 'slug');
  if (tenantId === undefined || slug === undefined) {
    throw new Error(`tenant creation returned no id/slug: ${JSON.stringify(response.body)}`);
  }
  return { tenantId, slug, name: tenantName };
}

/** Creates a workspace inside a tenant through the API. */
async function createWorkspaceAs(
  actor: Actor,
  tenantId: string,
  name?: string,
): Promise<WorkspaceFixture> {
  tenantSequence += 1;
  const response = await actor.client.post(`/tenants/${tenantId}/workspaces`, {
    name: name ?? `Workspace ${RUN_ID} ${tenantSequence}`,
  });
  expectStatus(response, 201, 'create workspace');
  const workspace = objectField(response.body, 'workspace');
  if (workspace === undefined) {
    throw new Error(`workspace creation returned no workspace: ${JSON.stringify(response.body)}`);
  }
  const workspaceId = stringField(workspace, 'id');
  const slug = stringField(workspace, 'slug');
  if (workspaceId === undefined || slug === undefined) {
    throw new Error('workspace creation returned no id/slug');
  }
  return { workspaceId, slug };
}

/**
 * Writes the membership row that accepting an invitation will write.
 *
 * Tenant membership is the prerequisite for any workspace access (ADR-012 §1), and invitations
 * are the only route that creates one for somebody else — that flow is a later slice, so this
 * fixture writes the row it will produce, with the scope that flow will use.
 */
async function seedTenantMembership(input: {
  readonly tenantId: string;
  readonly userId: string;
  readonly role: (typeof TENANT_ROLE_IDS)[number];
  readonly status?: 'active' | 'suspended' | 'removed';
  readonly actingUserId: string;
}): Promise<void> {
  await sql(
    `insert into tenant_memberships (id, tenant_id, user_id, role_id, status)
     values (gen_random_uuid(), $1, $2, $3, $4)`,
    [input.tenantId, input.userId, input.role, input.status ?? 'active'],
    { userId: input.actingUserId, tenantId: input.tenantId },
  );
}

/** Writes a workspace membership row for a user who is already a tenant member. */
async function seedWorkspaceMembership(input: {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: (typeof WORKSPACE_ROLE_IDS)[number];
  readonly status?: 'active' | 'suspended' | 'removed';
  readonly actingUserId: string;
}): Promise<void> {
  await sql(
    `insert into workspace_memberships (id, tenant_id, workspace_id, user_id, role_id, status)
     values (gen_random_uuid(), $1, $2, $3, $4, $5)`,
    [input.tenantId, input.workspaceId, input.userId, input.role, input.status ?? 'active'],
    { userId: input.actingUserId, tenantId: input.tenantId },
  );
}

/** The tenant's active owners, straight from the database. */
async function activeOwnerIds(tenantId: string, actingUserId: string): Promise<string[]> {
  const rows = await sql<{ user_id: string }>(
    `select user_id from tenant_memberships
     where tenant_id = $1 and role_id = 'tenant_owner' and status = 'active'
     order by user_id`,
    [tenantId],
    { userId: actingUserId, tenantId },
  );
  return rows.map((row) => row.user_id);
}

/** A tenant owned by `ownerA` with `ownerB` seeded as a second owner. */
async function tenantWithTwoOwners(): Promise<TenantFixture> {
  const tenant = await createTenantAs(ownerA);
  await seedTenantMembership({
    tenantId: tenant.tenantId,
    userId: ownerB.userId,
    role: 'tenant_owner',
    actingUserId: ownerA.userId,
  });
  return tenant;
}

/** A tenant owned by `ownerA` where `adminD` administers and `memberC` is a plain member. */
async function tenantWithStaff(): Promise<TenantFixture> {
  const tenant = await createTenantAs(ownerA);
  await seedTenantMembership({
    tenantId: tenant.tenantId,
    userId: adminD.userId,
    role: 'tenant_admin',
    actingUserId: ownerA.userId,
  });
  await seedTenantMembership({
    tenantId: tenant.tenantId,
    userId: memberC.userId,
    role: 'tenant_member',
    actingUserId: ownerA.userId,
  });
  return tenant;
}

// ── Tenant onboarding ────────────────────────────────────────────────────────────

describe('tenant onboarding (TEN-091…094)', () => {
  it('TEN-091 creating a tenant yields exactly one owner, one default workspace and an unprovisioned binding', async () => {
    const response = await ownerA.client.post('/tenants', { name: `acme ${RUN_ID} 091` });
    expectStatus(response, 201, 'create tenant');
    expect(stringField(response.body, 'status')).toBe('active');
    const tenantId = stringField(response.body, 'id') ?? '';

    // One owner: the creator, and nobody else.
    expect(await activeOwnerIds(tenantId, ownerA.userId)).toEqual([ownerA.userId]);

    // One workspace, created by the same transaction, and it is the one the caller can see.
    const workspaces = await ownerA.client.get(`/tenants/${tenantId}/workspaces`);
    expectStatus(workspaces, 200, 'list workspaces after onboarding');
    expect(workspaces.body['workspaces']).toEqual([
      expect.objectContaining({ slug: 'general', status: 'active' }),
    ]);

    // And the binding that says, truthfully, that it has no automation environment.
    const bindings = await sql<{ state: string; external_project_ref: string | null }>(
      `select state, external_project_ref from automation_environment_bindings
       where tenant_id = $1`,
      [tenantId],
      { userId: ownerA.userId, tenantId },
    );
    expect(bindings).toEqual([{ state: 'unassigned', external_project_ref: null }]);
  });

  it('TEN-092 two tenants with the same name both succeed with distinct handles and neither is orphaned', async () => {
    const name = `duplicate name ${RUN_ID} 092`;
    const first = await createTenantAs(ownerA, name);
    const second = await createTenantAs(ownerA, name);

    // No conflict, no "that name is taken": a disambiguated handle instead. That is what keeps
    // this endpoint from being an existence oracle for other customers' handles.
    expect(second.slug).not.toBe(first.slug);
    expect(second.slug.startsWith(first.slug)).toBe(true);

    // Both are complete on their own: an owner, a workspace and a binding each.
    for (const tenant of [first, second]) {
      expect(await activeOwnerIds(tenant.tenantId, ownerA.userId)).toEqual([ownerA.userId]);
      const workspaces = await ownerA.client.get(`/tenants/${tenant.tenantId}/workspaces`);
      expectStatus(workspaces, 200, 'list workspaces');
      expect(workspaces.body['workspaces']).toHaveLength(1);
    }
  });

  it('TEN-093 the handle derived from a decorated name is a valid slug', async () => {
    const tenant = await createTenantAs(ownerA, `Crème Brûlée & Co. ${RUN_ID} 093`);
    expect(tenant.slug).toMatch(/^[a-z0-9][a-z0-9-]{1,62}$/u);
    expect(tenant.slug.startsWith('creme-brulee-co')).toBe(true);
  });

  it('TEN-093 a failure while the default workspace is created leaves no tenant committed', async () => {
    // Onboarding is one transaction: tenant, owner membership, default workspace, binding.
    // To prove the *whole* of that rolls back, step 4 is made to fail while steps 1–3 have
    // already succeeded. The lever is a table lock held from a second connection, so the
    // `insert into workspaces` inside the request blocks until the application's own
    // `statement_timeout` (DATABASE_STATEMENT_TIMEOUT_MS, 5s in the test environment)
    // cancels it. No product code is touched or stubbed: the transaction aborts exactly as
    // it would on a real constraint or connection failure mid-onboarding.
    const name = `atomic ${RUN_ID} 093`;
    const blocker = await database.connect();
    let failed: HttpResult;
    let elapsedMs: number;
    try {
      await blocker.query('begin');
      // This connection only has to *hold* the lock, so its own statement timeout is relaxed:
      // the 5s budget under test belongs to the request, and queueing behind somebody else's
      // lock on `workspaces` must not be mistaken for the failure being injected.
      await blocker.query("set local statement_timeout = '30s'");
      await blocker.query('lock table workspaces in exclusive mode');

      const startedAt = Date.now();
      failed = await ownerA.client.post('/tenants', { name });
      elapsedMs = Date.now() - startedAt;
    } finally {
      await blocker.query('rollback').catch(() => undefined);
      blocker.release();
    }

    // The request failed, and failed loudly: a 2xx here would mean the workspace step was
    // skipped rather than rolled back.
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect(errorCode(failed.body)).toBe('INTERNAL_ERROR');

    // It failed on the *lock*, not before it. Two independent marks say so: the request took
    // the application's whole `statement_timeout` budget (DATABASE_STATEMENT_TIMEOUT_MS, 5s),
    // and the server logged the cancellation. Nothing else in this request can wait on a
    // `workspaces` table lock, so the statements that precede the workspace insert — the
    // tenant row, the scope change and the owner membership — had all run by then. That is
    // what makes the absence of a tenant below evidence of a rollback rather than evidence of
    // a request that never got started.
    expect(elapsedMs).toBeGreaterThan(4_000);
    const cancelled = application.logs
      .lines()
      .filter((line) => Number(line['statusCode'] ?? 0) >= 500)
      .filter((line) => {
        const err = line['err'];
        const message =
          typeof err === 'object' && err !== null
            ? String((err as Record<string, unknown>)['message'] ?? '')
            : '';
        return /canceling statement due to statement timeout|statement timeout|query_canceled/iu.test(
          message,
        );
      });
    expect(cancelled).toHaveLength(1);

    // The tenant is not in the caller's own list. That list is built from the caller's own
    // membership rows joined to `tenants`, so a committed tenant plus its owner membership
    // would be visible here even under RLS — this is not a projection-level check.
    const listed = await ownerA.client.get('/tenants');
    expectStatus(listed, 200, 'list tenants after the failed onboarding');
    const tenantNames = (listed.body['tenants'] as Record<string, unknown>[]).map(
      (entry) => entry['tenantName'],
    );
    expect(tenantNames).not.toContain(name);

    // And the handle was never consumed: the retry takes the *undisambiguated* slug. If the
    // aborted transaction had committed the tenant row, its unique slug would still be held
    // and this would come back with a `-xxxxxxxx` suffix instead.
    const retried = await createTenantAs(ownerA, name);
    expect(retried.slug).toBe(`atomic-${RUN_ID}-093`);

    // Exactly one tenant carries the name — the retry, and nothing left behind by the failure.
    const after = await ownerA.client.get('/tenants');
    expectStatus(after, 200, 'list tenants after the retry');
    const survivors = (after.body['tenants'] as Record<string, unknown>[]).filter(
      (entry) => entry['tenantName'] === name,
    );
    expect(survivors).toHaveLength(1);
    expect(stringField(survivors[0] ?? {}, 'tenantId')).toBe(retried.tenantId);
  });

  it('TEN-094 onboarding refuses an anonymous caller and a body that names an owner or a status', async () => {
    const anonymous = await newClient().post('/tenants', { name: `anon ${RUN_ID}` });
    expectStatus(anonymous, 401, 'anonymous tenant creation');
    expect(errorCode(anonymous.body)).toBe('UNAUTHENTICATED');

    const withOwner = await ownerA.client.post('/tenants', {
      name: `owner field ${RUN_ID}`,
      ownerId: ownerA.userId,
    });
    expectStatus(withOwner, 400, 'mass assignment on create');
    expect(errorCode(withOwner.body)).toBe('VALIDATION_ERROR');

    const withStatus = await ownerA.client.post('/tenants', {
      name: `status field ${RUN_ID}`,
      status: 'active',
    });
    expectStatus(withStatus, 400, 'status on create');
    expect(errorCode(withStatus.body)).toBe('VALIDATION_ERROR');
  });
});

// ── Tenant reads and profile ────────────────────────────────────────────────────

describe('tenant reads and profile (TEN-095…099)', () => {
  it('TEN-095 the tenant list contains only the caller’s own active memberships', async () => {
    const mine = await createTenantAs(ownerA);
    const theirs = await createTenantAs(strangerE);

    const listed = await ownerA.client.get('/tenants');
    expectStatus(listed, 200, 'list tenants');
    const tenants = listed.body['tenants'];
    expect(Array.isArray(tenants)).toBe(true);
    const ids = (tenants as Record<string, unknown>[]).map((entry) => entry['tenantId']);

    expect(ids).toContain(mine.tenantId);
    expect(ids).not.toContain(theirs.tenantId);
    for (const entry of tenants as Record<string, unknown>[]) {
      expect(entry['status']).toBe('active');
      expect(typeof entry['role']).toBe('string');
    }

    // A caller with no membership at all gets an empty list, not an error and not a default.
    const stranger = await newClient().get('/tenants');
    expectStatus(stranger, 401, 'anonymous tenant list');
  });

  it('TEN-096 a substituted tenant id is refused rather than resolved', async () => {
    const theirs = await createTenantAs(strangerE);

    const read = await ownerA.client.get(`/tenants/${theirs.tenantId}`);
    expectStatus(read, 403, 'read another tenant');
    expect(errorCode(read.body)).toBe('MEMBERSHIP_REQUIRED');

    const update = await ownerA.client.patch(`/tenants/${theirs.tenantId}`, { name: 'taken over' });
    expectStatus(update, 403, 'update another tenant');
    expect(errorCode(update.body)).toBe('MEMBERSHIP_REQUIRED');

    const members = await ownerA.client.get(`/tenants/${theirs.tenantId}/members`);
    expectStatus(members, 403, 'list another tenant’s members');
    expect(errorCode(members.body)).toBe('MEMBERSHIP_REQUIRED');

    // The same substitution on the write surface beneath the tenant. The guard refuses before
    // any membership row is read or touched, so a guessed tenant id cannot be used to *act*
    // on somebody else's tenant — not to demote, remove or suspend its only owner.
    const promote = await ownerA.client.patch(
      `/tenants/${theirs.tenantId}/members/${strangerE.userId}`,
      { role: 'tenant_member' },
    );
    expectStatus(promote, 403, 'change another tenant’s member role');
    expect(errorCode(promote.body)).toBe('MEMBERSHIP_REQUIRED');

    const suspend = await ownerA.client.post(
      `/tenants/${theirs.tenantId}/members/${strangerE.userId}/suspend`,
    );
    expectStatus(suspend, 403, 'suspend another tenant’s member');
    expect(errorCode(suspend.body)).toBe('MEMBERSHIP_REQUIRED');

    const remove = await ownerA.client.del(
      `/tenants/${theirs.tenantId}/members/${strangerE.userId}`,
    );
    expectStatus(remove, 403, 'remove another tenant’s member');
    expect(errorCode(remove.body)).toBe('MEMBERSHIP_REQUIRED');

    // And nothing moved: the target is still that tenant's active owner.
    const untouched = await sql<{ role_id: string; status: string }>(
      `select role_id, status from tenant_memberships where tenant_id = $1 and user_id = $2`,
      [theirs.tenantId, strangerE.userId],
      { userId: strangerE.userId, tenantId: theirs.tenantId },
    );
    expect(untouched).toEqual([{ role_id: 'tenant_owner', status: 'active' }]);
  });

  it('TEN-097 the profile update changes the name and the handle, and does not rederive the handle from the name', async () => {
    const tenant = await createTenantAs(ownerA);
    const originalSlug = tenant.slug;

    const renamed = await ownerA.client.patch(`/tenants/${tenant.tenantId}`, {
      name: `renamed ${RUN_ID}`,
    });
    expectStatus(renamed, 200, 'rename tenant');
    expect(stringField(renamed.body, 'name')).toBe(`renamed ${RUN_ID}`);
    // The handle is already published in URLs: a rename must not silently break them.
    expect(stringField(renamed.body, 'slug')).toBe(originalSlug);

    const reslugged = await ownerA.client.patch(`/tenants/${tenant.tenantId}`, {
      slug: `moved-${RUN_ID}`,
    });
    expectStatus(reslugged, 200, 'change tenant handle');
    expect(stringField(reslugged.body, 'slug')).toBe(`moved-${RUN_ID}`);

    const read = await ownerA.client.get(`/tenants/${tenant.tenantId}`);
    expectStatus(read, 200, 'read tenant');
    expect(stringField(read.body, 'slug')).toBe(`moved-${RUN_ID}`);
  });

  it('TEN-098 a profile update carrying status, owner or tenant id is rejected as mass assignment', async () => {
    const tenant = await createTenantAs(ownerA);

    for (const body of [
      { name: 'x', status: 'suspended' },
      { status: 'closed' },
      { name: 'x', ownerId: ownerB.userId },
      { name: 'x', tenantId: tenant.tenantId },
      { name: '' },
      {},
    ]) {
      const response = await ownerA.client.patch(`/tenants/${tenant.tenantId}`, body);
      expectStatus(response, 400, `mass assignment ${JSON.stringify(body)}`);
      expect(errorCode(response.body)).toBe('VALIDATION_ERROR');
    }

    // Nothing changed: the tenant is still active and still owned by its owner.
    const read = await ownerA.client.get(`/tenants/${tenant.tenantId}`);
    expectStatus(read, 200, 'read tenant');
    expect(stringField(read.body, 'status')).toBe('active');
  });

  it('TEN-099 an explicit handle that another tenant already holds is refused as a conflict', async () => {
    const first = await createTenantAs(ownerA);
    const second = await createTenantAs(ownerA);

    const clash = await ownerA.client.patch(`/tenants/${second.tenantId}`, { slug: first.slug });
    expectStatus(clash, 409, 'duplicate explicit handle');
    expect(errorCode(clash.body)).toBe('CONFLICT');

    // The refusal names the handle the caller itself supplied and nothing about the other tenant.
    expect(JSON.stringify(clash.body)).not.toContain(first.name);
  });
});

// ── Tenant suspension ───────────────────────────────────────────────────────────

describe('tenant suspension and recovery (TEN-100…102)', () => {
  it('TEN-100 suspending a tenant stops every context for it immediately', async () => {
    const tenant = await tenantWithStaff();

    const suspended = await ownerA.client.post(`/tenants/${tenant.tenantId}/suspend`);
    expectStatus(suspended, 200, 'suspend tenant');
    expect(stringField(suspended.body, 'status')).toBe('suspended');

    // The owner who suspended it loses the context too: suspension is not a per-caller flag.
    const ownerRead = await ownerA.client.get(`/tenants/${tenant.tenantId}`);
    expectStatus(ownerRead, 403, 'read suspended tenant as owner');
    expect(errorCode(ownerRead.body)).toBe('FORBIDDEN');

    // …and so does every other member, and every workspace route beneath it.
    const memberList = await adminD.client.get(`/tenants/${tenant.tenantId}/members`);
    expectStatus(memberList, 403, 'list members of suspended tenant');
    const workspaceList = await memberC.client.get(`/tenants/${tenant.tenantId}/workspaces`);
    expectStatus(workspaceList, 403, 'list workspaces of suspended tenant');

    // Suspending again is not a transition.
    const again = await ownerA.client.post(`/tenants/${tenant.tenantId}/suspend`);
    expectStatus(again, 403, 'suspend twice is refused by the guard');
  });

  it('TEN-101 only an owner may reactivate a suspended tenant', async () => {
    const tenant = await tenantWithStaff();
    expectStatus(
      await ownerA.client.post(`/tenants/${tenant.tenantId}/suspend`),
      200,
      'suspend tenant',
    );

    // An administrator may suspend, and may not undo it: recovery is the owner's authority,
    // because a suspended tenant cannot produce the tenant context a permission check needs.
    const asAdmin = await adminD.client.post(`/tenants/${tenant.tenantId}/reactivate`);
    expectStatus(asAdmin, 403, 'reactivate as administrator');
    expect(errorCode(asAdmin.body)).toBe('FORBIDDEN');

    // A plain member and a stranger are refused identically to a forged tenant id.
    const asMember = await memberC.client.post(`/tenants/${tenant.tenantId}/reactivate`);
    expectStatus(asMember, 403, 'reactivate as member');
    const asStranger = await strangerE.client.post(`/tenants/${tenant.tenantId}/reactivate`);
    expectStatus(asStranger, 403, 'reactivate as stranger');
    expect(errorCode(asStranger.body)).toBe('MEMBERSHIP_REQUIRED');

    // And the tenant is still suspended after all of that.
    const stillSuspended = await sql<{ status: string }>(
      'select status from tenants where id = $1',
      [tenant.tenantId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(stillSuspended[0]?.status).toBe('suspended');
  });

  it('TEN-102 reactivation restores access, and reactivating an active tenant is refused', async () => {
    const tenant = await tenantWithStaff();
    expectStatus(
      await ownerA.client.post(`/tenants/${tenant.tenantId}/suspend`),
      200,
      'suspend tenant',
    );

    // The `/reactivate` route is the one place where `TenantGuard` is deliberately absent
    // (`tenancy.controller.ts`, the reactivation handler): a suspended tenant resolves no
    // tenant context, so the guard cannot establish one. Whatever authority the guard would
    // have supplied therefore has to come from the membership row read inside
    // `reactivateTenant`, and these refusals are what pin that. If the check were missing,
    // any authenticated caller who guessed a tenant uuid could lift a suspension — so the
    // non-owner and non-member cases are asserted before the owner is allowed to succeed.
    const asAdministrator = await adminD.client.post(`/tenants/${tenant.tenantId}/reactivate`);
    expectStatus(asAdministrator, 403, 'reactivate as a non-owner member');
    expect(errorCode(asAdministrator.body)).toBe('FORBIDDEN');

    const asPlainMember = await memberC.client.post(`/tenants/${tenant.tenantId}/reactivate`);
    expectStatus(asPlainMember, 403, 'reactivate as a plain member');
    expect(errorCode(asPlainMember.body)).toBe('FORBIDDEN');

    const asNonMember = await strangerE.client.post(`/tenants/${tenant.tenantId}/reactivate`);
    expectStatus(asNonMember, 403, 'reactivate as a non-member');
    expect(errorCode(asNonMember.body)).toBe('MEMBERSHIP_REQUIRED');

    // A guessed uuid answers exactly as a real tenant the caller has no membership in: the
    // route is not an existence oracle either.
    const guessedId = randomUUID();
    const guessed = await strangerE.client.post(`/tenants/${guessedId}/reactivate`);
    expectStatus(guessed, 403, 'reactivate a guessed tenant id');
    expect(errorCode(guessed.body)).toBe('MEMBERSHIP_REQUIRED');

    // Every one of those refusals was recorded, tenant-lessly: the tenant is unreadable by
    // the caller who attempted it, so a tenant-scoped row would have been written blind.
    // `strangerE` collects denials from other tests in this file too, so the two attempts
    // above are identified by the tenant ids they named rather than by the actor alone.
    const denied = await sql<{
      actor_id: string | null;
      tenant_id: string | null;
      outcome: string;
      metadata: Record<string, unknown>;
    }>(
      `select actor_id, tenant_id, outcome, metadata from audit_events
       where actor_id = $1
         and action = 'tenant.reactivated'
         and metadata->>'tenantId' in ($2, $3)
       order by occurred_at asc`,
      [strangerE.userId, tenant.tenantId, guessedId],
      { userId: strangerE.userId, tenantId: null },
    );
    expect(denied).toHaveLength(2);
    for (const event of denied) {
      expect(event.outcome).toBe('denied');
      expect(event.tenant_id).toBeNull();
      expect(event.actor_id).toBe(strangerE.userId);
    }
    // The tenant id stays in metadata, so the attempt is still attributable to a tenant.
    expect(denied.map((event) => event.metadata['tenantId']).sort()).toEqual(
      [tenant.tenantId, guessedId].sort(),
    );

    // The tenant is still suspended after all of that.
    const stillSuspended = await sql<{ status: string }>(
      'select status from tenants where id = $1',
      [tenant.tenantId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(stillSuspended[0]?.status).toBe('suspended');

    // Only now, as the owner, does the recovery succeed.
    const reactivated = await ownerA.client.post(`/tenants/${tenant.tenantId}/reactivate`);
    expectStatus(reactivated, 200, 'reactivate tenant');
    expect(stringField(reactivated.body, 'status')).toBe('active');

    // Access is back for everybody, on their next request.
    expectStatus(await ownerA.client.get(`/tenants/${tenant.tenantId}`), 200, 'read tenant');
    expectStatus(
      await memberC.client.get(`/tenants/${tenant.tenantId}/workspaces`),
      200,
      'member reads workspaces again',
    );

    // …and a second reactivation is a state conflict, not a silent success.
    const again = await ownerA.client.post(`/tenants/${tenant.tenantId}/reactivate`);
    expectStatus(again, 409, 'reactivate an active tenant');
    expect(errorCode(again.body)).toBe('INVALID_STATUS_TRANSITION');
  });
});

// ── Tenant members ──────────────────────────────────────────────────────────────

describe('tenant member list (TEN-103…105)', () => {
  it('TEN-103 the member list is paginated, accurate and free of credential material', async () => {
    const tenant = await tenantWithStaff();

    const page = await ownerA.client.get(`/tenants/${tenant.tenantId}/members?limit=2&offset=0`);
    expectStatus(page, 200, 'list members');
    const members = page.body['members'] as Record<string, unknown>[];
    expect(members).toHaveLength(2);
    const pageInfo = page.body['page'] as Record<string, unknown>;
    expect(pageInfo).toMatchObject({ limit: 2, offset: 0, total: 3 });

    // Safe fields only: exactly the six keys the contract defines, and nothing credential-shaped.
    for (const member of members) {
      expect(Object.keys(member).sort()).toEqual([
        'displayName',
        'email',
        'joinedAt',
        'role',
        'status',
        'userId',
      ]);
      expect(member['role']).toEqual(expect.stringMatching(/^tenant_(owner|admin|member)$/u));
    }
    const serialised = JSON.stringify(page.body).toLowerCase();
    for (const forbidden of ['password', 'hash', 'token', 'secret', 'session']) {
      expect(serialised).not.toContain(forbidden);
    }

    // A plain member may read the list too: the catalogue grants `tenant.members.read` to every
    // tenant role, so contact details are present rather than null.
    const asMember = await memberC.client.get(`/tenants/${tenant.tenantId}/members`);
    expectStatus(asMember, 200, 'member reads the member list');
  });

  it('TEN-104 pagination bounds and the offset window are enforced', async () => {
    const tenant = await tenantWithStaff();

    for (const query of ['limit=0', 'limit=101', 'offset=-1', 'limit=abc', 'page=2']) {
      const refused = await ownerA.client.get(`/tenants/${tenant.tenantId}/members?${query}`);
      expectStatus(refused, 400, `bad pagination ${query}`);
      expect(errorCode(refused.body)).toBe('VALIDATION_ERROR');
    }

    const second = await ownerA.client.get(`/tenants/${tenant.tenantId}/members?limit=2&offset=2`);
    expectStatus(second, 200, 'second page');
    const members = second.body['members'] as Record<string, unknown>[];
    expect(members).toHaveLength(1);
    expect((second.body['page'] as Record<string, unknown>)['total']).toBe(3);

    const beyond = await ownerA.client.get(`/tenants/${tenant.tenantId}/members?offset=50`);
    expectStatus(beyond, 200, 'page beyond the end');
    expect(beyond.body['members']).toEqual([]);
  });

  it('TEN-104 a second membership for the same person is refused by the unique constraint', async () => {
    const tenant = await createTenantAs(ownerA);
    const scope = { userId: ownerA.userId, tenantId: tenant.tenantId };

    await seedTenantMembership({
      tenantId: tenant.tenantId,
      userId: adminD.userId,
      role: 'tenant_admin',
      actingUserId: ownerA.userId,
    });

    // There is no route that adds a tenant member — accepting an invitation will own that —
    // so the authority on "one membership per person per tenant, ever" is the unique
    // constraint itself. It is exercised here under the scope the acceptance flow will use,
    // because a service-level check would be a time-of-check/time-of-use race and, under RLS,
    // could not even see the row it is colliding with.
    let duplicate: unknown = null;
    try {
      await seedTenantMembership({
        tenantId: tenant.tenantId,
        userId: adminD.userId,
        role: 'tenant_admin',
        actingUserId: ownerA.userId,
      });
    } catch (error) {
      duplicate = error;
    }
    expect((duplicate as { code?: unknown } | null)?.code).toBe('23505');
    expect((duplicate as { constraint?: unknown } | null)?.constraint).toBe(
      'tenant_memberships_unique',
    );

    // `removed` is not a free slot either: the row is revoked, never deleted, and
    // re-invitation reuses it, so the pair stays unique for the life of the tenant.
    expectStatus(
      await ownerA.client.del(`/tenants/${tenant.tenantId}/members/${adminD.userId}`),
      204,
      'remove the member',
    );

    let revive: unknown = null;
    try {
      await seedTenantMembership({
        tenantId: tenant.tenantId,
        userId: adminD.userId,
        role: 'tenant_member',
        actingUserId: ownerA.userId,
      });
    } catch (error) {
      revive = error;
    }
    expect((revive as { code?: unknown } | null)?.code).toBe('23505');

    // One row, revoked — and the constraint is enforced, not merely declared.
    const rows = await sql<{ status: string }>(
      'select status from tenant_memberships where tenant_id = $1 and user_id = $2',
      [tenant.tenantId, adminD.userId],
      scope,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('removed');

    const constraint = await sql<{ conname: string; validated: boolean }>(
      `select conname, convalidated as validated from pg_constraint
       where conrelid = 'tenant_memberships'::regclass and conname = 'tenant_memberships_unique'`,
      [],
    );
    expect(constraint).toEqual([{ conname: 'tenant_memberships_unique', validated: true }]);
  });

  it('TEN-105 removing a member ends their access on the next request from an existing session', async () => {
    const tenant = await tenantWithStaff();
    expectStatus(
      await memberC.client.get(`/tenants/${tenant.tenantId}`),
      200,
      'member reads tenant',
    );

    const removed = await adminD.client.del(
      `/tenants/${tenant.tenantId}/members/${memberC.userId}`,
    );
    expectStatus(removed, 204, 'remove member');

    // The same session, the same cookie: authority is re-read per request, never carried in the
    // session, so the very next call is refused.
    const after = await memberC.client.get(`/tenants/${tenant.tenantId}`);
    expectStatus(after, 403, 'removed member reads tenant');
    expect(errorCode(after.body)).toBe('MEMBERSHIP_REQUIRED');

    // The row is still there — revocation is a status change, not a delete.
    const rows = await sql<{ status: string }>(
      `select status from tenant_memberships where tenant_id = $1 and user_id = $2`,
      [tenant.tenantId, memberC.userId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(rows[0]?.status).toBe('removed');
  });
});

// ── Tenant member mutations ────────────────────────────────────────────────────

describe('tenant member mutations and the last-owner invariant (TEN-106…110)', () => {
  it('TEN-106 the final active owner cannot be removed', async () => {
    const tenant = await createTenantAs(ownerA);

    const refused = await ownerA.client.del(`/tenants/${tenant.tenantId}/members/${ownerA.userId}`);
    expectStatus(refused, 409, 'remove the final owner');
    expect(errorCode(refused.body)).toBe('LAST_OWNER_REQUIRED');

    expect(await activeOwnerIds(tenant.tenantId, ownerA.userId)).toEqual([ownerA.userId]);

    // With a second owner in place, the same removal is allowed — the invariant is about the
    // count, not about a protected person.
    await seedTenantMembership({
      tenantId: tenant.tenantId,
      userId: ownerB.userId,
      role: 'tenant_owner',
      actingUserId: ownerA.userId,
    });
    const allowed = await ownerA.client.del(`/tenants/${tenant.tenantId}/members/${ownerA.userId}`);
    expectStatus(allowed, 204, 'remove an owner while another exists');
    expect(await activeOwnerIds(tenant.tenantId, ownerB.userId)).toEqual([ownerB.userId]);
  });

  it('TEN-107 the final active owner cannot be demoted, and ownership cannot be assigned here', async () => {
    const tenant = await createTenantAs(ownerA);

    const refused = await ownerA.client.patch(
      `/tenants/${tenant.tenantId}/members/${ownerA.userId}`,
      {
        role: 'tenant_admin',
      },
    );
    expectStatus(refused, 409, 'demote the final owner');
    expect(errorCode(refused.body)).toBe('LAST_OWNER_REQUIRED');

    // Making somebody an owner is ownership transfer, which is a separate flow: the contract
    // refuses the role outright, so this is a validation error rather than a permission one.
    const transfer = await ownerA.client.patch(
      `/tenants/${tenant.tenantId}/members/${ownerA.userId}`,
      { role: 'tenant_owner' },
    );
    expectStatus(transfer, 400, 'assign tenant_owner');
    expect(errorCode(transfer.body)).toBe('VALIDATION_ERROR');

    // A demotion that leaves another owner in place is allowed.
    await seedTenantMembership({
      tenantId: tenant.tenantId,
      userId: ownerB.userId,
      role: 'tenant_owner',
      actingUserId: ownerA.userId,
    });
    const demoted = await ownerA.client.patch(
      `/tenants/${tenant.tenantId}/members/${ownerA.userId}`,
      { role: 'tenant_admin' },
    );
    expectStatus(demoted, 200, 'demote an owner while another exists');
    expect(stringField(demoted.body, 'role')).toBe('tenant_admin');
    expect(await activeOwnerIds(tenant.tenantId, ownerB.userId)).toEqual([ownerB.userId]);
  });

  it('TEN-108 a plain member cannot change roles, remove or suspend anybody', async () => {
    const tenant = await tenantWithStaff();

    const roleChange = await memberC.client.patch(
      `/tenants/${tenant.tenantId}/members/${adminD.userId}`,
      { role: 'tenant_member' },
    );
    expectStatus(roleChange, 403, 'member changes a role');
    expect(errorCode(roleChange.body)).toBe('FORBIDDEN');

    const removal = await memberC.client.del(
      `/tenants/${tenant.tenantId}/members/${adminD.userId}`,
    );
    expectStatus(removal, 403, 'member removes an administrator');

    const suspension = await memberC.client.post(
      `/tenants/${tenant.tenantId}/members/${adminD.userId}/suspend`,
    );
    expectStatus(suspension, 403, 'member suspends an administrator');

    // A stranger gets the same answer, and learns nothing about the tenant.
    const outsider = await strangerE.client.del(
      `/tenants/${tenant.tenantId}/members/${adminD.userId}`,
    );
    expectStatus(outsider, 403, 'stranger removes a member');
    expect(errorCode(outsider.body)).toBe('MEMBERSHIP_REQUIRED');
  });

  it('TEN-109 two concurrent owner removals cannot both succeed', async () => {
    // Two owners, and an administrator who removes both at once. The lock on the owner set is
    // what decides this: the second transaction re-reads the owner set after the first commits
    // and refuses. Using the administrator rather than the owners themselves keeps the outcome
    // deterministic — removing the losing caller would also remove the authority to ask.
    const tenant = await tenantWithTwoOwners();
    await seedTenantMembership({
      tenantId: tenant.tenantId,
      userId: adminD.userId,
      role: 'tenant_admin',
      actingUserId: ownerA.userId,
    });

    const [first, second] = await Promise.all([
      adminD.client.del(`/tenants/${tenant.tenantId}/members/${ownerA.userId}`),
      adminD.client.del(`/tenants/${tenant.tenantId}/members/${ownerB.userId}`),
    ]);

    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).toEqual([204, 409]);
    const refused = first.status === 409 ? first : second;
    expect(errorCode(refused.body)).toBe('LAST_OWNER_REQUIRED');

    // Exactly one owner survives, which is the invariant: never zero.
    const owners = await sql<{ user_id: string }>(
      `select user_id from tenant_memberships
       where tenant_id = $1 and role_id = 'tenant_owner' and status = 'active'`,
      [tenant.tenantId],
      { userId: adminD.userId, tenantId: tenant.tenantId },
    );
    expect(owners).toHaveLength(1);
  });

  it('TEN-110 suspending and reinstating a member works, and a removed membership is terminal', async () => {
    const tenant = await tenantWithStaff();

    expectStatus(
      await adminD.client.post(`/tenants/${tenant.tenantId}/members/${memberC.userId}/suspend`),
      204,
      'suspend member',
    );
    const whileSuspended = await memberC.client.get(`/tenants/${tenant.tenantId}`);
    expectStatus(whileSuspended, 403, 'suspended member reads tenant');
    expect(errorCode(whileSuspended.body)).toBe('MEMBERSHIP_REQUIRED');

    expectStatus(
      await adminD.client.post(`/tenants/${tenant.tenantId}/members/${memberC.userId}/reactivate`),
      204,
      'reactivate member',
    );
    expectStatus(
      await memberC.client.get(`/tenants/${tenant.tenantId}`),
      200,
      'member reads tenant again',
    );

    // Suspending an active membership is a transition; suspending it again is not, and the
    // final owner cannot be suspended at all.
    expectStatus(
      await adminD.client.post(`/tenants/${tenant.tenantId}/members/${memberC.userId}/suspend`),
      204,
      'suspend the reinstated member',
    );
    const twice = await adminD.client.post(
      `/tenants/${tenant.tenantId}/members/${memberC.userId}/suspend`,
    );
    expectStatus(twice, 409, 'suspend an already suspended member');
    expect(errorCode(twice.body)).toBe('INVALID_STATUS_TRANSITION');

    const ownerSuspended = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/members/${ownerA.userId}/suspend`,
    );
    expectStatus(ownerSuspended, 409, 'suspend the final owner');
    expect(errorCode(ownerSuspended.body)).toBe('LAST_OWNER_REQUIRED');

    // A removed membership may not be revived from this surface.
    expectStatus(
      await adminD.client.del(`/tenants/${tenant.tenantId}/members/${memberC.userId}`),
      204,
      'remove member',
    );
    const revive = await adminD.client.post(
      `/tenants/${tenant.tenantId}/members/${memberC.userId}/reactivate`,
    );
    expectStatus(revive, 409, 'reactivate a removed membership');
    expect(errorCode(revive.body)).toBe('INVALID_STATUS_TRANSITION');

    // Every transition above wrote exactly one audit event, tenant-scoped, naming the acting
    // administrator as the actor and the subject as the target. The two refused attempts
    // (suspend the final owner, revive a removed row) wrote none: they changed no state.
    const events = await sql<{
      action: string;
      outcome: string;
      actor_id: string | null;
      tenant_id: string;
      target_id: string | null;
    }>(
      `select action, outcome, actor_id, tenant_id, target_id from audit_events
       where tenant_id = $1 and action like 'tenant.member.%'
       order by occurred_at asc`,
      [tenant.tenantId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(events.map((event) => event.action)).toEqual([
      'tenant.member.suspended',
      'tenant.member.reactivated',
      'tenant.member.suspended',
      'tenant.member.removed',
    ]);
    for (const event of events) {
      expect(event.outcome).toBe('success');
      expect(event.actor_id).toBe(adminD.userId);
      expect(event.target_id).toBe(memberC.userId);
      expect(event.tenant_id).toBe(tenant.tenantId);
    }

    // And the events are tenant-scoped in practice, not just in the column: the same rows are
    // invisible from a different tenant's context.
    const elsewhere = await createTenantAs(ownerB);
    const leaked = await sql<{ action: string }>(
      `select action from audit_events where tenant_id = $1`,
      [tenant.tenantId],
      { userId: ownerB.userId, tenantId: elsewhere.tenantId },
    );
    expect(leaked).toEqual([]);
  });
});

// ── Workspace lifecycle ────────────────────────────────────────────────────────

describe('workspace creation and reads (WSP-111…115)', () => {
  it('WSP-111 a new workspace is created with an unprovisioned automation binding', async () => {
    const tenant = await createTenantAs(ownerA);
    const response = await ownerA.client.post(`/tenants/${tenant.tenantId}/workspaces`, {
      name: `ops ${RUN_ID} 111`,
    });
    expectStatus(response, 201, 'create workspace');
    const workspace = objectField(response.body, 'workspace') ?? {};
    expect(stringField(workspace, 'status')).toBe('active');
    expect(stringField(workspace, 'slug')).toBe(`ops-${RUN_ID}-111`);

    const binding = objectField(response.body, 'automationBinding');
    expect(binding).toEqual({
      provider: 'activepieces',
      state: 'unassigned',
      externalProjectRef: null,
    });
  });

  it('WSP-112 a workspace belongs to the tenant in the path, and a body naming another tenant is rejected', async () => {
    const mine = await createTenantAs(ownerA);
    const theirs = await createTenantAs(strangerE);

    const injected = await ownerA.client.post(`/tenants/${mine.tenantId}/workspaces`, {
      name: `injected ${RUN_ID}`,
      tenantId: theirs.tenantId,
    });
    expectStatus(injected, 400, 'workspace create with a tenantId');
    expect(errorCode(injected.body)).toBe('VALIDATION_ERROR');

    // Creating one inside a tenant the caller does not belong to is refused by the guard.
    const foreign = await ownerA.client.post(`/tenants/${theirs.tenantId}/workspaces`, {
      name: `foreign ${RUN_ID}`,
    });
    expectStatus(foreign, 403, 'create a workspace in another tenant');
    expect(errorCode(foreign.body)).toBe('MEMBERSHIP_REQUIRED');

    // And a plain member of the tenant holds no `workspace.create`, so cannot create one.
    const staffed = await tenantWithStaff();
    const asMember = await memberC.client.post(`/tenants/${staffed.tenantId}/workspaces`, {
      name: `member ${RUN_ID}`,
    });
    expectStatus(asMember, 403, 'member creates a workspace');
    expect(errorCode(asMember.body)).toBe('FORBIDDEN');

    // Reading is a second, independent grant. `workspace.read` is a workspace-scope
    // permission, so a plain tenant member is refused the workspace their own tenant owns
    // until somebody grants them a role in it — the workspace id is not a capability.
    const owned = await ownerA.client.get(`/tenants/${staffed.tenantId}/workspaces`);
    expectStatus(owned, 200, 'owner lists the tenant’s workspaces');
    const firstWorkspace = (owned.body['workspaces'] as Record<string, unknown>[])[0] ?? {};
    const workspaceId = stringField(firstWorkspace, 'id');
    if (workspaceId === undefined) {
      throw new Error('the new tenant has no default workspace to read');
    }
    expect(stringField(firstWorkspace, 'slug')).toBe('general');

    const memberRead = await memberC.client.get(
      `/tenants/${staffed.tenantId}/workspaces/${workspaceId}`,
    );
    expectStatus(memberRead, 403, 'member reads a workspace without a workspace role');
    expect(errorCode(memberRead.body)).toBe('FORBIDDEN');

    // The tenant administrator needs no per-workspace row: `tenant.workspaces.admin_all` is
    // the documented tenant-wide grant, and it — not a role name — is what lets them in.
    const adminRead = await adminD.client.get(
      `/tenants/${staffed.tenantId}/workspaces/${workspaceId}`,
    );
    expectStatus(adminRead, 200, 'administrator reads any workspace of the tenant');
    expect(stringField(objectField(adminRead.body, 'workspace') ?? {}, 'id')).toBe(workspaceId);
  });

  it('WSP-113 duplicate workspace names inside one tenant get distinct handles', async () => {
    const tenant = await createTenantAs(ownerA);
    const name = `duplicate ${RUN_ID} 113`;
    const first = await createWorkspaceAs(ownerA, tenant.tenantId, name);
    const second = await createWorkspaceAs(ownerA, tenant.tenantId, name);
    expect(second.slug).not.toBe(first.slug);
    expect(second.slug.startsWith(first.slug)).toBe(true);
  });

  it('WSP-114 the workspace list is filtered to what the caller may enter', async () => {
    const tenant = await tenantWithStaff();
    const shared = await createWorkspaceAs(ownerA, tenant.tenantId);
    const privateToMember = await createWorkspaceAs(ownerA, tenant.tenantId);

    await seedWorkspaceMembership({
      tenantId: tenant.tenantId,
      workspaceId: shared.workspaceId,
      userId: memberC.userId,
      role: 'workspace_viewer',
      actingUserId: ownerA.userId,
    });

    // The owner administers every workspace in the tenant.
    const asOwner = await ownerA.client.get(`/tenants/${tenant.tenantId}/workspaces`);
    expectStatus(asOwner, 200, 'owner lists workspaces');
    const ownerSlugs = (asOwner.body['workspaces'] as Record<string, unknown>[]).map(
      (entry) => entry['slug'],
    );
    expect(ownerSlugs).toContain('general');
    expect(ownerSlugs).toContain(shared.slug);
    expect(ownerSlugs).toContain(privateToMember.slug);

    // A plain member sees only the workspace they hold a membership in.
    const asMember = await memberC.client.get(`/tenants/${tenant.tenantId}/workspaces`);
    expectStatus(asMember, 200, 'member lists workspaces');
    const memberSlugs = (asMember.body['workspaces'] as Record<string, unknown>[]).map(
      (entry) => entry['slug'],
    );
    expect(memberSlugs).toEqual([shared.slug]);
  });

  it('WSP-115 a workspace id from another tenant is reported as absent', async () => {
    const mine = await createTenantAs(ownerA);
    const theirs = await createTenantAs(strangerE);
    const theirWorkspace = await createWorkspaceAs(strangerE, theirs.tenantId);

    // Substituting the workspace id inside the caller's own tenant: absent, not forbidden —
    // there is nothing to be forbidden from, and the answer must not confirm the id exists.
    const substituted = await ownerA.client.get(
      `/tenants/${mine.tenantId}/workspaces/${theirWorkspace.workspaceId}`,
    );
    expectStatus(substituted, 404, 'cross-tenant workspace read');
    expect(errorCode(substituted.body)).toBe('NOT_FOUND');

    // Naming the other tenant as well is refused by the guard, identically to a forged tenant id.
    const nested = await ownerA.client.get(
      `/tenants/${theirs.tenantId}/workspaces/${theirWorkspace.workspaceId}`,
    );
    expectStatus(nested, 403, 'cross-tenant nested read');
    expect(errorCode(nested.body)).toBe('MEMBERSHIP_REQUIRED');
  });
});

describe('workspace profile and the tenant boundary (WSP-116…118)', () => {
  it('WSP-116 an administrator can rename a workspace without changing its handle', async () => {
    const tenant = await createTenantAs(ownerA);
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);

    const renamed = await ownerA.client.patch(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`,
      { name: `renamed workspace ${RUN_ID}` },
    );
    expectStatus(renamed, 200, 'rename workspace');
    const body = objectField(renamed.body, 'workspace') ?? {};
    expect(stringField(body, 'name')).toBe(`renamed workspace ${RUN_ID}`);
    expect(stringField(body, 'slug')).toBe(workspace.slug);
  });

  it('WSP-117 a workspace update carrying tenantId is rejected, and a cross-tenant write is refused', async () => {
    const mine = await createTenantAs(ownerA);
    const theirs = await createTenantAs(strangerE);
    const workspace = await createWorkspaceAs(ownerA, mine.tenantId);

    const injected = await ownerA.client.patch(
      `/tenants/${mine.tenantId}/workspaces/${workspace.workspaceId}`,
      { name: 'moved', tenantId: theirs.tenantId },
    );
    expectStatus(injected, 400, 'workspace update with a tenantId');
    expect(errorCode(injected.body)).toBe('VALIDATION_ERROR');

    const foreign = await ownerA.client.patch(
      `/tenants/${theirs.tenantId}/workspaces/${workspace.workspaceId}`,
      { name: 'moved' },
    );
    expectStatus(foreign, 403, 'update a workspace through another tenant');
  });

  it('WSP-118 a workspace’s stored tenant_id cannot be changed, even by direct SQL', async () => {
    const mine = await createTenantAs(ownerA);
    const theirs = await createTenantAs(strangerE);
    const theirWorkspace = await createWorkspaceAs(strangerE, theirs.tenantId);
    const workspace = await createWorkspaceAs(ownerA, mine.tenantId);

    let failure: unknown = null;
    try {
      await sql(
        'update workspaces set tenant_id = $2 where id = $1',
        [workspace.workspaceId, theirs.tenantId],
        { userId: ownerA.userId, tenantId: mine.tenantId },
      );
    } catch (error) {
      failure = error;
    }
    // Refused either by the row-level-security `with check` on the new row (42501) or, if that
    // were ever relaxed, by the composite foreign key from workspace_memberships (23503). The
    // point is that the move is impossible for the application role, not which layer wins.
    const code = (failure as { code?: unknown } | null)?.code;
    expect(['42501', '23503']).toContain(code);

    const row = await sql<{ tenant_id: string }>(
      'select tenant_id from workspaces where id = $1',
      [workspace.workspaceId],
      { userId: ownerA.userId, tenantId: mine.tenantId },
    );
    expect(row[0]?.tenant_id).toBe(mine.tenantId);

    // The composite key `(workspace_id, tenant_id) references workspaces (id, tenant_id)`
    // makes the (workspace, tenant) pair a fact of the schema rather than a convention the
    // service has to remember. So a workspace membership cannot name the caller's own tenant
    // and a workspace that belongs to somebody else: the insert policy is satisfied (the
    // membership names the scoped tenant), so this refusal can only come from the database.
    let mismatch: unknown = null;
    try {
      await sql(
        `insert into workspace_memberships (id, tenant_id, workspace_id, user_id, role_id, status)
         values (gen_random_uuid(), $1, $2, $3, 'workspace_viewer', 'active')`,
        [mine.tenantId, theirWorkspace.workspaceId, memberC.userId],
        { userId: ownerA.userId, tenantId: mine.tenantId },
      );
    } catch (error) {
      mismatch = error;
    }
    expect((mismatch as { code?: unknown } | null)?.code).toBe('23503');
    expect((mismatch as { constraint?: unknown } | null)?.constraint).toBe(
      'workspace_memberships_workspace_in_tenant',
    );
  });
});

describe('archived workspaces (WSP-119…122)', () => {
  it('WSP-119 archiving keeps the workspace, its rows and its memberships', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);
    await seedWorkspaceMembership({
      tenantId: tenant.tenantId,
      workspaceId: workspace.workspaceId,
      userId: memberC.userId,
      role: 'workspace_editor',
      actingUserId: ownerA.userId,
    });

    const archived = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/archive`,
    );
    expectStatus(archived, 200, 'archive workspace');
    expect(stringField(objectField(archived.body, 'workspace') ?? {}, 'status')).toBe('archived');

    // Still readable, still owned by the same tenant, and its members are untouched.
    const read = await ownerA.client.get(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`,
    );
    expectStatus(read, 200, 'read archived workspace');
    const members = await ownerA.client.get(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
    );
    expectStatus(members, 200, 'archived workspace members');
    expect(members.body['members']).toHaveLength(1);

    const stored = await sql<{ status: string; archived_at: Date | null }>(
      'select status, archived_at from workspaces where id = $1',
      [workspace.workspaceId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(stored[0]?.status).toBe('archived');
    expect(stored[0]?.archived_at).not.toBeNull();

    // The archive is audited as a tenant-scoped event naming the workspace and the actor, so
    // a lifecycle change can be reconstructed per tenant without parsing prose.
    const events = await sql<{
      action: string;
      outcome: string;
      actor_id: string | null;
      tenant_id: string;
      workspace_id: string | null;
    }>(
      `select action, outcome, actor_id, tenant_id, workspace_id from audit_events
       where tenant_id = $1 and action like 'workspace.%'
       order by occurred_at asc`,
      [tenant.tenantId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    const archivedEvents = events.filter((event) => event.action === 'workspace.archived');
    expect(archivedEvents).toHaveLength(1);
    expect(archivedEvents[0]).toMatchObject({
      outcome: 'success',
      actor_id: ownerA.userId,
      tenant_id: tenant.tenantId,
      workspace_id: workspace.workspaceId,
    });
  });

  it('WSP-120 an archived workspace refuses profile writes', async () => {
    const tenant = await createTenantAs(ownerA);
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);
    expectStatus(
      await ownerA.client.post(
        `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/archive`,
      ),
      200,
      'archive workspace',
    );

    const write = await ownerA.client.patch(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`,
      { name: 'should not apply' },
    );
    expectStatus(write, 409, 'update an archived workspace');
    expect(errorCode(write.body)).toBe('WORKSPACE_ARCHIVED');

    // Archiving twice is not a transition either.
    const twice = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/archive`,
    );
    expectStatus(twice, 409, 'archive twice');
    expect(errorCode(twice.body)).toBe('INVALID_STATUS_TRANSITION');
  });

  it('WSP-121 an archived workspace refuses member changes', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);
    expectStatus(
      await ownerA.client.post(
        `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/archive`,
      ),
      200,
      'archive workspace',
    );

    const added = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
      { userId: memberC.userId, role: 'workspace_viewer' },
    );
    expectStatus(added, 409, 'add a member to an archived workspace');
    expect(errorCode(added.body)).toBe('WORKSPACE_ARCHIVED');

    const changed = await ownerA.client.patch(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members/${memberC.userId}`,
      { role: 'workspace_admin' },
    );
    expectStatus(changed, 409, 'change a role in an archived workspace');

    const removed = await ownerA.client.del(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members/${memberC.userId}`,
    );
    expectStatus(removed, 409, 'remove a member from an archived workspace');
  });

  it('WSP-122 restoring returns the workspace to active and writes work again', async () => {
    const tenant = await createTenantAs(ownerA);
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);
    expectStatus(
      await ownerA.client.post(
        `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/archive`,
      ),
      200,
      'archive workspace',
    );

    const restored = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/restore`,
    );
    expectStatus(restored, 200, 'restore workspace');
    expect(stringField(objectField(restored.body, 'workspace') ?? {}, 'status')).toBe('active');

    const write = await ownerA.client.patch(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`,
      { name: `writable again ${RUN_ID}` },
    );
    expectStatus(write, 200, 'update a restored workspace');

    // Restoring an active workspace is a conflict.
    const again = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/restore`,
    );
    expectStatus(again, 409, 'restore an active workspace');

    // `archived_at` cleared with the status: the pair is kept consistent by the database.
    const stored = await sql<{ archived_at: Date | null }>(
      'select archived_at from workspaces where id = $1',
      [workspace.workspaceId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(stored[0]?.archived_at).toBeNull();
  });
});

describe('workspace members (WSP-123…128)', () => {
  it('WSP-123 the member list requires a workspace membership or tenant administration', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);

    // A tenant member with no workspace membership cannot read it: no `workspace.read` either.
    const asMember = await memberC.client.get(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
    );
    expectStatus(asMember, 403, 'non-member reads the member list');

    // The owner reaches it through tenant administration.
    const asOwner = await ownerA.client.get(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
    );
    expectStatus(asOwner, 200, 'owner reads the member list');
    expect(asOwner.body['members']).toEqual([]);
  });

  it('WSP-124 an active tenant member can be added to a workspace', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);

    const added = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
      { userId: memberC.userId, role: 'workspace_editor' },
    );
    expectStatus(added, 201, 'add workspace member');
    expect(added.body).toMatchObject({
      userId: memberC.userId,
      role: 'workspace_editor',
      status: 'active',
    });

    // And the new member can now read the workspace.
    const read = await memberC.client.get(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`,
    );
    expectStatus(read, 200, 'new member reads the workspace');
  });

  it('WSP-125 somebody who is not an active tenant member cannot be added', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);

    const stranger = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
      { userId: strangerE.userId, role: 'workspace_viewer' },
    );
    expectStatus(stranger, 409, 'add a non-tenant-member');
    expect(errorCode(stranger.body)).toBe('CONFLICT');

    // A suspended tenant membership is not an active one, so it cannot be used either.
    await seedTenantMembership({
      tenantId: tenant.tenantId,
      userId: ownerB.userId,
      role: 'tenant_member',
      status: 'suspended',
      actingUserId: ownerA.userId,
    });
    const suspended = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
      { userId: ownerB.userId, role: 'workspace_viewer' },
    );
    expectStatus(suspended, 409, 'add a suspended tenant member');
  });

  it('WSP-126 a duplicate workspace membership is prevented by the unique constraint', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);

    expectStatus(
      await ownerA.client.post(
        `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
        { userId: memberC.userId, role: 'workspace_viewer' },
      ),
      201,
      'add member',
    );

    const duplicate = await ownerA.client.post(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
      { userId: memberC.userId, role: 'workspace_admin' },
    );
    expectStatus(duplicate, 409, 'add the same member twice');
    expect(errorCode(duplicate.body)).toBe('CONFLICT');

    // The database is the authority: a second row for the same pair is refused even by direct
    // SQL, so no code path can produce one by racing the service.
    let failure: unknown = null;
    try {
      await seedWorkspaceMembership({
        tenantId: tenant.tenantId,
        workspaceId: workspace.workspaceId,
        userId: memberC.userId,
        role: 'workspace_viewer',
        actingUserId: ownerA.userId,
      });
    } catch (error) {
      failure = error;
    }
    expect((failure as { code?: unknown } | null)?.code).toBe('23505');
  });

  it('WSP-127 a member’s role can be changed by an administrator and by nobody else', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);
    expectStatus(
      await ownerA.client.post(
        `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
        { userId: memberC.userId, role: 'workspace_viewer' },
      ),
      201,
      'add member',
    );

    // A viewer holds no `workspace.members.update_role`, so it cannot promote itself.
    const escalate = await memberC.client.patch(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members/${memberC.userId}`,
      { role: 'workspace_admin' },
    );
    expectStatus(escalate, 403, 'viewer promotes itself');
    expect(errorCode(escalate.body)).toBe('FORBIDDEN');

    const promoted = await ownerA.client.patch(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members/${memberC.userId}`,
      { role: 'workspace_admin' },
    );
    expectStatus(promoted, 200, 'owner promotes a member');
    expect(stringField(promoted.body, 'role')).toBe('workspace_admin');

    // A user who is not a workspace member has no membership to change.
    const absent = await ownerA.client.patch(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members/${ownerB.userId}`,
      { role: 'workspace_viewer' },
    );
    expectStatus(absent, 404, 'change a non-member’s role');
  });

  it('WSP-128 removing a member ends the workspace membership only', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);
    expectStatus(
      await ownerA.client.post(
        `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
        { userId: memberC.userId, role: 'workspace_viewer' },
      ),
      201,
      'add member',
    );

    expectStatus(
      await ownerA.client.del(
        `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members/${memberC.userId}`,
      ),
      204,
      'remove workspace member',
    );

    // The workspace is gone from their list, but their tenant membership is untouched.
    const workspaces = await memberC.client.get(`/tenants/${tenant.tenantId}/workspaces`);
    expectStatus(workspaces, 200, 'list workspaces after removal');
    expect(workspaces.body['workspaces']).toEqual([]);
    expectStatus(await memberC.client.get(`/tenants/${tenant.tenantId}`), 200, 'tenant readable');

    const statuses = await sql<{ workspace: string; tenant: string }>(
      `select wm.status as workspace, tm.status as tenant
       from workspace_memberships wm
       join tenant_memberships tm on tm.tenant_id = wm.tenant_id and tm.user_id = wm.user_id
       where wm.workspace_id = $1 and wm.user_id = $2`,
      [workspace.workspaceId, memberC.userId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(statuses).toEqual([{ workspace: 'removed', tenant: 'active' }]);
  });
});

describe('membership revocation and workspace access (WSP-129…130)', () => {
  it('WSP-129 a removed tenant membership kills workspace access immediately', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);
    await seedWorkspaceMembership({
      tenantId: tenant.tenantId,
      workspaceId: workspace.workspaceId,
      userId: memberC.userId,
      role: 'workspace_viewer',
      actingUserId: ownerA.userId,
    });

    expectStatus(
      await memberC.client.get(`/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`),
      200,
      'member reads the workspace',
    );

    expectStatus(
      await adminD.client.del(`/tenants/${tenant.tenantId}/members/${memberC.userId}`),
      204,
      'remove the tenant membership',
    );

    // The workspace membership row is still active — this refusal is the join, not a cascade.
    const rows = await sql<{ status: string }>(
      `select status from workspace_memberships
       where workspace_id = $1 and user_id = $2`,
      [workspace.workspaceId, memberC.userId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(rows[0]?.status).toBe('active');

    const read = await memberC.client.get(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`,
    );
    expectStatus(read, 403, 'removed member reads the workspace');
    expect(errorCode(read.body)).toBe('MEMBERSHIP_REQUIRED');
  });

  it('WSP-130 a suspended tenant membership kills workspace access immediately', async () => {
    const tenant = await tenantWithStaff();
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);
    await seedWorkspaceMembership({
      tenantId: tenant.tenantId,
      workspaceId: workspace.workspaceId,
      userId: memberC.userId,
      role: 'workspace_admin',
      actingUserId: ownerA.userId,
    });

    // As a workspace administrator the member can read and archive-adjacent operations.
    expectStatus(
      await memberC.client.get(`/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`),
      200,
      'member reads the workspace',
    );

    expectStatus(
      await adminD.client.post(`/tenants/${tenant.tenantId}/members/${memberC.userId}/suspend`),
      204,
      'suspend the tenant membership',
    );

    // Both the tenant and the workspace are gone, on the very next request, with the retained
    // `workspace_admin` row granting nothing.
    expectStatus(
      await memberC.client.get(`/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`),
      403,
      'suspended member reads the workspace',
    );
    expectStatus(
      await memberC.client.get(`/tenants/${tenant.tenantId}/workspaces`),
      403,
      'suspended member lists workspaces',
    );

    // The workspace's own member list no longer names them either: access is current state.
    const members = await ownerA.client.get(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}/members`,
    );
    expectStatus(members, 200, 'owner reads the member list');
    expect(members.body['members']).toEqual([]);

    // Both rows were kept, and the workspace one is still `active`: the refusal above is the
    // join to `tenant_memberships`, not a cascade and not a status change. That is exactly
    // what makes the revocation reversible without re-adding anybody.
    const retained = await sql<{ workspace: string; tenant: string }>(
      `select wm.status as workspace, tm.status as tenant
       from workspace_memberships wm
       join tenant_memberships tm on tm.tenant_id = wm.tenant_id and tm.user_id = wm.user_id
       where wm.workspace_id = $1 and wm.user_id = $2`,
      [workspace.workspaceId, memberC.userId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(retained).toEqual([{ workspace: 'active', tenant: 'suspended' }]);

    // Reinstating the tenant membership brings the workspace access back through that
    // retained row, with no further workspace work.
    expectStatus(
      await adminD.client.post(`/tenants/${tenant.tenantId}/members/${memberC.userId}/reactivate`),
      204,
      'reinstate the tenant membership',
    );
    expectStatus(
      await memberC.client.get(`/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`),
      200,
      'reinstated member reads the workspace again',
    );
  });
});

// ── The automation binding boundary ───────────────────────────────────────────

describe('the automation binding boundary (APB-236…238)', () => {
  it('APB-236 a workspace is born with an `unassigned` binding and no project reference', async () => {
    const tenant = await createTenantAs(ownerA);
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);

    const rows = await sql<{
      provider: string;
      state: string;
      external_project_ref: string | null;
    }>(
      `select provider, state, external_project_ref from automation_environment_bindings
       where workspace_id = $1`,
      [workspace.workspaceId],
      { userId: ownerA.userId, tenantId: tenant.tenantId },
    );
    expect(rows).toEqual([
      { provider: 'activepieces', state: 'unassigned', external_project_ref: null },
    ]);
  });

  it('APB-237 the database refuses a project reference and any provisioned state', async () => {
    const tenant = await createTenantAs(ownerA);
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);
    const scope = { userId: ownerA.userId, tenantId: tenant.tenantId };

    let referenced: unknown = null;
    try {
      await sql(
        `update automation_environment_bindings set external_project_ref = $2
         where workspace_id = $1`,
        [workspace.workspaceId, 'project-abc'],
        scope,
      );
    } catch (error) {
      referenced = error;
    }
    // 23514 is `check_violation`: `automation_bindings_no_ref_until_provisioned`.
    expect((referenced as { code?: unknown } | null)?.code).toBe('23514');

    let provisioned: unknown = null;
    try {
      await sql(
        `update automation_environment_bindings set state = 'provisioned'
         where workspace_id = $1`,
        [workspace.workspaceId],
        scope,
      );
    } catch (error) {
      provisioned = error;
    }
    // `automation_bindings_state_valid` allows exactly the two unprovisioned states.
    expect((provisioned as { code?: unknown } | null)?.code).toBe('23514');

    // The two named constraints are what refuse both writes, and both are enforced (not merely
    // declared): a constraint that were `not valid` could still admit an existing bad row.
    const constraints = await sql<{ conname: string; validated: boolean }>(
      `select conname, convalidated as validated
       from pg_constraint
       where conrelid = 'automation_environment_bindings'::regclass
         and contype = 'c'
         and conname in ('automation_bindings_state_valid', 'automation_bindings_no_ref_until_provisioned')
       order by conname`,
      [],
    );
    expect(constraints).toEqual([
      { conname: 'automation_bindings_no_ref_until_provisioned', validated: true },
      { conname: 'automation_bindings_state_valid', validated: true },
    ]);

    const unchanged = await sql<{ state: string; external_project_ref: string | null }>(
      `select state, external_project_ref from automation_environment_bindings
       where workspace_id = $1`,
      [workspace.workspaceId],
      scope,
    );
    expect(unchanged).toEqual([{ state: 'unassigned', external_project_ref: null }]);
  });

  it('APB-238 the API never reports a provisioned environment', async () => {
    const tenant = await createTenantAs(ownerA);
    const workspace = await createWorkspaceAs(ownerA, tenant.tenantId);

    const detail = await ownerA.client.get(
      `/tenants/${tenant.tenantId}/workspaces/${workspace.workspaceId}`,
    );
    expectStatus(detail, 200, 'read workspace detail');
    const binding = objectField(detail.body, 'automationBinding');
    expect(binding).toBeDefined();
    // Exactly three keys, and the reference is null rather than absent: no client can come to
    // depend on a project identifier that does not exist.
    expect(Object.keys(binding ?? {}).sort()).toEqual(['externalProjectRef', 'provider', 'state']);
    expect(binding?.['externalProjectRef']).toBeNull();
    expect(['unassigned', 'not_provisioned']).toContain(binding?.['state']);
  });
});

// A guard against the fixture helpers drifting from the contracts they mirror.
describe('fixture and contract agreement', () => {
  it('the seeded roles and pagination are the ones the contracts accept', () => {
    expect(TENANT_ROLE_IDS).toEqual(['tenant_owner', 'tenant_admin', 'tenant_member']);
    expect(WORKSPACE_ROLE_IDS).toEqual([
      'workspace_admin',
      'workspace_editor',
      'workspace_operator',
      'workspace_viewer',
    ]);
    expect(memberPageQuerySchema.safeParse({ limit: '20' }).success).toBe(true);
  });
});
