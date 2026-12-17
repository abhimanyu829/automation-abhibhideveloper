import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AuthClient,
  createAuthHarness,
  type AuthHarness,
  type HttpResult,
} from '../helpers/auth-harness';

/**
 * The Phase 4 load baseline (§15): 100 users across 10 tenants, several workspaces each,
 * concurrent login and session validation, mixed list/read traffic, cross-tenant denial
 * attempts, and connection-pool reuse.
 *
 * This is a *baseline verification target*, not a capacity claim. It exists so the identity
 * foundation cannot quietly acquire a bottleneck that nobody measured, and so the numbers in the
 * completion report are reproducible rather than remembered.
 *
 * Everything is driven over real HTTP through `supertest` against the real application, the real
 * PostgreSQL (runtime role, RLS enforced) and the real Redis. Fixtures are created through the
 * product's own endpoints wherever an endpoint exists — registration, email verification, login,
 * tenant creation, workspace creation — and with scoped SQL only where Phase 4 has no endpoint
 * (adding a member without an invitation round-trip, and extra workspaces beyond the default).
 *
 * The measured percentiles are printed and written to `artifacts/phase4-load-baseline.json`. The
 * assertions deliberately bound only what a load test can honestly assert on a developer
 * machine: every request must succeed (or be denied, for the denial cases) and no operation may
 * exceed a generous latency ceiling. Absolute latency belongs in the report, not in a pass/fail
 * gate that a busy laptop could fail.
 */

const TENANTS = 10;
const USERS_PER_TENANT = 10;
const EXTRA_WORKSPACES = 2;
const CONCURRENCY = 16;
const PASSWORD = 'load-baseline-Password-1';

interface Timing {
  readonly samples: number[];
}

function summarise(timing: Timing): { n: number; p50: number; p95: number; p99: number; max: number } {
  const sorted = [...timing.samples].sort((a, b) => a - b);
  const at = (fraction: number): number => {
    if (sorted.length === 0) return 0;
    const index = Math.min(sorted.length - 1, Math.floor(fraction * sorted.length));
    return sorted[index] ?? 0;
  };
  return {
    n: sorted.length,
    p50: Math.round(at(0.5)),
    p95: Math.round(at(0.95)),
    p99: Math.round(at(0.99)),
    max: Math.round(sorted[sorted.length - 1] ?? 0),
  };
}

/** Runs every task with a bounded number in flight, timing each one. */
async function measure<T>(
  tasks: readonly (() => Promise<T>)[],
  onResult: (result: T, index: number) => void,
): Promise<number[]> {
  const durations: number[] = new Array<number>(tasks.length).fill(0);
  let next = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, async () => {
    for (;;) {
      const index = next++;
      const task = tasks[index];
      if (task === undefined) return;
      const started = performance.now();
      const result = await task();
      durations[index] = performance.now() - started;
      onResult(result, index);
    }
  });
  await Promise.all(workers);
  return durations;
}

/**
 * A request to a non-auth route, carrying the session cookies and CSRF header the way a browser
 * would. `AuthClient` is scoped to `/api/v1/auth`, so tenant and workspace reads are issued here.
 */
function apiRequest(
  harness: AuthHarness,
  client: AuthClient,
  method: 'get' | 'post' | 'patch' | 'delete',
  path: string,
  body?: unknown,
): Promise<HttpResult> {
  const jar = client.snapshot();
  let pending = harness.http()[method](path).set('origin', harness.origin);
  if (jar.size > 0) {
    pending = pending.set(
      'cookie',
      [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
    );
  }
  const csrf = [...jar.entries()].find(([name]) => name.toLowerCase().includes('csrf'))?.[1];
  if (csrf !== undefined) {
    pending = pending.set('x-csrf-token', csrf);
  }
  if (body !== undefined) {
    pending = pending.send(body as object);
  }
  return pending.then((response) => ({
    status: response.status,
    headers: response.headers as Record<string, string | string[] | undefined>,
    body: (response.body ?? {}) as Record<string, unknown>,
  }));
}

interface Account {
  readonly email: string;
  readonly userId: string;
  readonly client: AuthClient;
  readonly tenantId: string;
}

const accounts: Account[] = [];
const tenantIds: string[] = [];
const failures: string[] = [];

function check(condition: boolean, message: string): void {
  if (!condition) failures.push(message);
}

function statusOf(result: HttpResult): number {
  return result.status;
}

describe('load baseline: 100 users across 10 tenants (§15)', () => {
  let harness: AuthHarness;
  const timings: Record<string, Timing> = {
    register: { samples: [] },
    verify: { samples: [] },
    login: { samples: [] },
    sessionValidation: { samples: [] },
    tenantList: { samples: [] },
    workspaceList: { samples: [] },
    memberList: { samples: [] },
    crossTenantDenial: { samples: [] },
  };

function samples(name: string): number[] {
  const timing = timings[name];
  if (timing === undefined) throw new Error(`unknown timing bucket: ${name}`);
  return timing.samples;
}
  beforeAll(async () => {
    harness = await createAuthHarness({ NODE_ENV: 'test', LOG_LEVEL: 'warn' });

    const suffix = String(Date.now()).slice(-7);

    // ── accounts: register and verify through the product's own endpoints ────────────────
    const registerTasks = Array.from({ length: TENANTS * USERS_PER_TENANT }, (_, index) => {
      const label = `load-${suffix}-${index}`;
      const email = harness.email(label);
      const client = new AuthClient(harness);
      return { label, email, client };
    });

    // Registration is serialised per account: the mail capture is per address, and issuing the
    // verification token must happen after that address's registration mail is the newest one.
    // The concurrency this baseline measures is the traffic a real deployment sees — logins,
    // session checks and list reads — not fixture setup.
    for (const { email, client } of registerTasks) {
      const startedRegister = performance.now();
      const registered = await client.post('/register', { email, password: PASSWORD });
      samples('register').push(performance.now() - startedRegister);
      check(statusOf(registered) === 202, `register answered ${String(statusOf(registered))}`);

      const startedVerify = performance.now();
      const verified = await client.post('/email/verification/confirm', {
        token: harness.capturedToken(email) ?? '',
      });
      samples('verify').push(performance.now() - startedVerify);
      check(statusOf(verified) === 200, `verification answered ${String(statusOf(verified))}`);
    }

    // Sign in once to learn each account's id; the measured login run comes later.
    const ids: { email: string; userId: string; client: AuthClient }[] = [];
    for (const entry of registerTasks) {
      const login = await entry.client.post('/login', { email: entry.email, password: PASSWORD });
      check(statusOf(login) === 200, `seed login answered ${String(statusOf(login))}`);
      const me = await entry.client.get('/me');
      const user = me.body['user'];
      const id =
        typeof user === 'object' && user !== null
          ? (user as Record<string, unknown>)['id']
          : undefined;
      if (typeof id !== 'string') {
        throw new Error(`no user id for ${entry.email}: ${JSON.stringify(me.body)}`);
      }
      ids.push({ email: entry.email, userId: id, client: entry.client });
    }

    // ── tenants: created by their first member through the product endpoint ──────────────
    for (let tenantIndex = 0; tenantIndex < TENANTS; tenantIndex += 1) {
      const owner = ids[tenantIndex * USERS_PER_TENANT];
      if (owner === undefined) throw new Error('missing owner account');
      const created = await apiRequest(harness, owner.client, 'post', '/api/v1/tenants', {
        name: `Load tenant ${suffix} ${String(tenantIndex)}`,
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const tenantId = created.body['id'];
      if (typeof tenantId !== 'string') {
        throw new Error(`no tenant id: ${JSON.stringify(created.body)}`);
      }
      tenantIds.push(tenantId);

      // The remaining nine join without an invitation round-trip — Phase 4 has no direct
      // member-add endpoint, so this is scoped SQL rather than a fabricated API.
      for (let memberIndex = 1; memberIndex < USERS_PER_TENANT; memberIndex += 1) {
        const member = ids[tenantIndex * USERS_PER_TENANT + memberIndex];
        if (member === undefined) throw new Error('missing member account');
        await harness.sql(
          `insert into tenant_memberships (tenant_id, user_id, role_id, status)
           values ($1, $2, 'tenant_member', 'active')
           on conflict do nothing`,
          [tenantId, member.userId],
          { userId: owner.userId, tenantId },
        );
      }

      // Two further workspaces per tenant, beyond the default one the bootstrap created.
      for (let workspaceIndex = 0; workspaceIndex < EXTRA_WORKSPACES; workspaceIndex += 1) {
        await harness.sql(
          `insert into workspaces (id, tenant_id, name, slug) values ($1, $2, $3, $4)`,
          [
            randomUUID(),
            tenantId,
            `Load workspace ${String(workspaceIndex)}`,
            `load-${String(workspaceIndex)}`,
          ],
          { userId: owner.userId, tenantId },
        );
      }

      for (let memberIndex = 0; memberIndex < USERS_PER_TENANT; memberIndex += 1) {
        const entry = ids[tenantIndex * USERS_PER_TENANT + memberIndex];
        if (entry === undefined) throw new Error('missing account');
        accounts.push({
          email: entry.email,
          userId: entry.userId,
          client: entry.client,
          tenantId,
        });
      }
    }

    expect(accounts).toHaveLength(TENANTS * USERS_PER_TENANT);
    expect(tenantIds).toHaveLength(TENANTS);
  }, 900_000);

  afterAll(async () => {
    await harness?.close();
  });

  it(
    'measures login, session validation, list reads and cross-tenant denial for 100 users',
    async () => {
      // ── 1. concurrent login, 100 real credential verifications ──────────────────────────
      samples('login').push(
        ...(await measure(
          accounts.map((account) => async () => {
            const client = new AuthClient(harness);
            const result = await client.post('/login', {
              email: account.email,
              password: PASSWORD,
            });
            return { result, client };
          }),
          (outcome) => {
            check(statusOf(outcome.result) === 200, `login answered ${String(statusOf(outcome.result))}`);
          },
        )),
      );

      // Fresh sessions for the read phase, one per account, so the reads are authenticated
      // exactly the way the product authenticates them.
      const clients = new Map<string, AuthClient>();
      await measure(
        accounts.map((account) => async () => {
          const client = new AuthClient(harness);
          const result = await client.post('/login', {
            email: account.email,
            password: PASSWORD,
          });
          if (result.status === 200) clients.set(account.userId, client);
          return result;
        }),
        (result) => check(statusOf(result) === 200, `session login answered ${String(statusOf(result))}`),
      );
      expect(clients.size).toBe(accounts.length);

      // ── 2. session validation ──────────────────────────────────────────────────────────
      samples('sessionValidation').push(
        ...(await measure(
          accounts.map((account) => async () => {
            const client = clients.get(account.userId);
            if (client === undefined) throw new Error('no client');
            return client.get('/me');
          }),
          (result) =>
            check(statusOf(result) === 200, `session validation answered ${String(statusOf(result))}`),
        )),
      );

      // ── 3. tenant list for every member ────────────────────────────────────────────────
      samples('tenantList').push(
        ...(await measure(
          accounts.map((account) => async () => {
            const client = clients.get(account.userId);
            if (client === undefined) throw new Error('no client');
            return apiRequest(harness, client, 'get', '/api/v1/tenants');
          }),
          (result) => check(statusOf(result) === 200, `tenant list answered ${String(statusOf(result))}`),
        )),
      );

      // ── 4. workspace list and member list, as each tenant owner ────────────────────────
      const owners = accounts.filter((_, index) => index % USERS_PER_TENANT === 0);
      const listTasks = owners.flatMap((owner) =>
        Array.from({ length: USERS_PER_TENANT }, () => async () => {
          const client = clients.get(owner.userId);
          if (client === undefined) throw new Error('no client');
          return apiRequest(harness, client, 'get', `/api/v1/tenants/${owner.tenantId}/workspaces`);
        }),
      );
      samples('workspaceList').push(
        ...(await measure(listTasks, (result) =>
          check(
            statusOf(result) === 200,
            `workspace list answered ${String(statusOf(result))}: ${JSON.stringify(result.body)}`,
          ),
        )),
      );

      const memberTasks = owners.flatMap((owner) =>
        Array.from({ length: USERS_PER_TENANT }, () => async () => {
          const client = clients.get(owner.userId);
          if (client === undefined) throw new Error('no client');
          return apiRequest(harness, client, 'get', `/api/v1/tenants/${owner.tenantId}/members?limit=25`);
        }),
      );
      samples('memberList').push(
        ...(await measure(memberTasks, (result) =>
          check(statusOf(result) === 200, `member list answered ${String(statusOf(result))}`),
        )),
      );

      // ── 5. cross-tenant denial attempts under load ─────────────────────────────────────
      const denials: string[] = [];
      samples('crossTenantDenial').push(
        ...(await measure(
          accounts.map((account, index) => async () => {
            const client = clients.get(account.userId);
            if (client === undefined) throw new Error('no client');
            const own = Math.floor(index / USERS_PER_TENANT);
            const foreign = tenantIds[(own + 1) % TENANTS] ?? '';
            const result = await apiRequest(harness, client, 'get', `/api/v1/tenants/${foreign}/workspaces`);
            return { result, foreign };
          }),
          (outcome) => {
            // Denied, and never with a body that names the other tenant.
            check(
              [403, 404].includes(statusOf(outcome.result)),
              `cross-tenant read answered ${String(statusOf(outcome.result))}`,
            );
            // A route-level 404 names the requested path, so the leak check is about content:
            // no workspace name of the other tenant may appear in the refusal.
            if (JSON.stringify(outcome.result.body).includes('Load workspace')) {
              denials.push(
                `refusal leaked workspace metadata (status ${String(statusOf(outcome.result))}): ` +
                  JSON.stringify(outcome.result.body).slice(0, 300),
              );
            }
          },
        )),
      );
      expect(denials, denials.join('; ')).toEqual([]);

      // ── report ────────────────────────────────────────────────────────────────────────
      const table = Object.entries(timings).map(([name, timing]) => ({
        operation: name,
        ...summarise(timing),
      }));

      const pool = await harness.sql<{ connections: number }>(
        `select count(*)::int as connections from pg_stat_activity where usename = current_user`,
        [],
        null,
      );

      const report = {
        measuredAt: new Date().toISOString(),
        configuration: {
          tenants: TENANTS,
          usersPerTenant: USERS_PER_TENANT,
          users: accounts.length,
          workspacesPerTenant: EXTRA_WORKSPACES + 1,
          concurrency: CONCURRENCY,
        },
        operations: table,
        runtime: {
          node: process.version,
          platform: process.platform,
          databaseConnectionsAtEnd: pool[0]?.connections ?? null,
        },
        failures,
      };

      process.stdout.write(`\nPhase 4 load baseline\n${JSON.stringify(report, null, 2)}\n`);
      const target = resolve(process.cwd(), '../../artifacts/phase4-load-baseline.json');
      mkdirSync(resolve(process.cwd(), '../../artifacts'), { recursive: true });
      writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

      // The invariant a load test can honestly enforce on a developer machine: nothing failed,
      // and nothing took an order of magnitude longer than a session check should.
      expect(failures, failures.slice(0, 10).join('; ')).toEqual([]);
      for (const row of table) {
        expect(row.p95, `${row.operation} p95 ${String(row.p95)}ms exceeds the ceiling`).toBeLessThan(
          2_000,
        );
      }
    },
    900_000,
  );
});
