import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_V1_PREFIX } from '@saas/contracts';
import { createAuthHarness, TEST_PASSWORD, type AuthHarness } from '../helpers/auth-harness';

/**
 * The workspace automation routes, end to end, through the real guards and the real database.
 *
 * The interesting half of this suite is what the routes refuse. With no licence, `embed-session`
 * must answer 403 `ACTIVEPIECES_FEATURE_NOT_LICENSED` after authenticating, authorizing, and
 * rate-limiting the caller — not 500, not 200, and not a project reference invented to make the
 * flow appear to work.
 */

const API = API_V1_PREFIX;
const CSRF_HEADER = 'x-csrf-token';

let harness: AuthHarness;
let owner: Actor;

interface Actor {
  readonly email: string;
  readonly userId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly jar: Map<string, string>;
}

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

class Client {
  constructor(
    private readonly h: AuthHarness,
    private readonly jar: Map<string, string>,
  ) {}

  private async send(method: 'get' | 'post', path: string, payload?: unknown): Promise<Reply> {
    let pending = this.h.http()[method](`${API}${path}`).set('origin', this.h.origin);
    if (this.jar.size > 0) {
      pending = pending.set(
        'cookie',
        [...this.jar].map(([name, value]) => `${name}=${value}`).join('; '),
      );
    }
    const csrf = this.jar.get(this.h.config.auth.csrfCookieName) ?? '';
    if (csrf !== '') {
      pending = pending.set(CSRF_HEADER, csrf);
    }
    if (payload !== undefined) {
      pending = pending.send(payload as object);
    }
    const response = await pending;
    for (const cookie of response.headers['set-cookie'] ?? []) {
      const [pair] = String(cookie).split(';');
      const index = pair?.indexOf('=') ?? -1;
      if (pair !== undefined && index > 0) {
        this.jar.set(pair.slice(0, index), pair.slice(index + 1));
      }
    }
    return {
      status: response.status,
      body: (response.body ?? {}) as Record<string, unknown>,
    };
  }

  get(path: string): Promise<Reply> {
    return this.send('get', path);
  }

  post(path: string, payload?: unknown): Promise<Reply> {
    return this.send('post', path, payload);
  }
}

function errorCode(reply: Reply): string | null {
  const error = reply.body['error'];
  return typeof error === 'object' && error !== null
    ? String((error as { code?: unknown }).code ?? '')
    : null;
}

function expectStatus(reply: Reply, status: number, label: string): Reply {
  // Printing the envelope on failure is the difference between "it broke" and "here is why".
  expect(reply.status, `${label}: ${JSON.stringify(reply.body)}`).toBe(status);
  return reply;
}

async function createActor(label: string): Promise<Actor> {
  const email = harness.email(label);
  const client = new Client(harness, new Map());
  expectStatus(
    await client.post('/auth/register', { email, password: TEST_PASSWORD }),
    202,
    `register ${label}`,
  );
  expectStatus(
    await client.post('/auth/email/verification/confirm', { token: harness.capturedToken(email) }),
    200,
    `verify ${label}`,
  );
  expectStatus(
    await client.post('/auth/login', { email, password: TEST_PASSWORD }),
    200,
    `login ${label}`,
  );
  const me = expectStatus(await client.get('/auth/me'), 200, `me ${label}`);
  const userId = String((me.body['user'] as Record<string, unknown>)['id']);

  const tenant = expectStatus(
    await client.post('/tenants', { name: `Automation ${label}` }),
    201,
    `tenant ${label}`,
  );
  const tenantId = String(tenant.body['id']);
  const workspace = expectStatus(
    await client.post(`/tenants/${tenantId}/workspaces`, { name: `${label} workspace` }),
    201,
    `workspace ${label}`,
  );
  const workspaceId = String((workspace.body['workspace'] as Record<string, unknown>)['id']);
  return { email, userId, tenantId, workspaceId, jar: client['jar'] };
}

describe('workspace automation routes', () => {
  beforeAll(async () => {
    // The base URL is set so that `instance_health` is AVAILABLE and `GET status` performs a real
    // probe against the running pinned instance. Nothing else is configured: no licence, no signing
    // key, no embed origin, which is exactly the deployment this suite is meant to describe.
    harness = await createAuthHarness({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080',
    });
    owner = await createActor('owner');
  }, 180_000);

  afterAll(async () => {
    await harness?.close();
  });

  const capabilitiesPath = (): string =>
    `/tenants/${owner.tenantId}/workspaces/${owner.workspaceId}/activepieces/capabilities`;
  const statusPath = (): string =>
    `/tenants/${owner.tenantId}/workspaces/${owner.workspaceId}/activepieces/status`;
  const sessionPath = (): string =>
    `/tenants/${owner.tenantId}/workspaces/${owner.workspaceId}/activepieces/embed-session`;

  it('P5-055/P5-062 requires a session before anything else', async () => {
    const anonymous = new Client(harness, new Map());
    const reply = await anonymous.get(capabilitiesPath());
    expectStatus(reply, 401, 'anonymous capabilities');
    expect(errorCode(reply)).toBe('UNAUTHENTICATED');
  });

  it('P5-062 denies a caller who is not a member of the tenant', async () => {
    const stranger = await createActor('stranger');
    const client = new Client(harness, stranger.jar);
    const reply = await client.get(capabilitiesPath());
    // Either a membership refusal or a not-found: both mean "you cannot learn this exists".
    expect([403, 404]).toContain(reply.status);
    expect(JSON.stringify(reply.body)).not.toContain(owner.workspaceId);
  });

  it('P5-007 reports the registry with the licence gate closed', async () => {
    const client = new Client(harness, owner.jar);
    const reply = expectStatus(await client.get(capabilitiesPath()), 200, 'capabilities');
    expect(reply.body['version']).toBe('0.95.0');
    expect(reply.body['licenceConfirmed']).toBe(false);
    expect(reply.body['phase3IngressReady']).toBe(false);

    const capabilities = reply.body['capabilities'] as Array<{
      id: string;
      state: string;
      detail: string;
    }>;
    const embed = capabilities.find((entry) => entry.id === 'embed_session');
    expect(embed?.state).toBe('LICENSE_GATED');
    expect(capabilities.find((entry) => entry.id === 'instance_health')?.state).toBe('AVAILABLE');
    for (const gated of [
      'activation',
      'webhook_triggers',
      'scheduled_triggers',
      'production_execution',
    ]) {
      expect(capabilities.find((entry) => entry.id === gated)?.state).not.toBe('AVAILABLE');
    }
    // No capability detail may contain a credential or an internal URL.
    expect(JSON.stringify(reply.body)).not.toMatch(/password|secret|token|ap_[A-Za-z0-9]{10}/u);
  });

  it('P5-010 reports health and licence separately, and never infers one from the other', async () => {
    const client = new Client(harness, owner.jar);
    const reply = await client.get(statusPath());
    if (reply.status !== 200) {
      const text = harness.logs.text();
      throw new Error(
        `status ${reply.status}: ${JSON.stringify(reply.body)} logtail=${text.slice(-1200)}`,
      );
    }
    expectStatus(reply, 200, 'status');
    expect(reply.body['healthy']).toBe(true);
    expect(reply.body['reachable']).toBe(true);
    // Healthy, and still unlicensed: the two facts are reported independently.
    expect(reply.body['licenceConfirmed']).toBe(false);
    const embed = reply.body['embed'] as {
      available: boolean;
      refusalCode: string | null;
      origin: string | null;
    };
    expect(embed.available).toBe(false);
    expect(embed.refusalCode).toBe('ACTIVEPIECES_FEATURE_NOT_LICENSED');
    expect(embed.origin).toBeNull();
    const binding = reply.body['binding'] as { state: string; provisioned: boolean };
    expect(binding.provisioned).toBe(false);
    expect(binding.state).not.toBe('provisioned');
  });

  it('P5-180 requires a CSRF token for the state-changing route', async () => {
    const client = new Client(harness, owner.jar);
    // A CSRF-less client: same cookies, no header.
    const bare = harness
      .http()
      .post(`${API}${sessionPath()}`)
      .set('origin', harness.origin)
      .set('cookie', [...owner.jar].map(([name, value]) => `${name}=${value}`).join('; '));
    const reply = await bare;
    expect([403, 400]).toContain(reply.status);
    expect(JSON.stringify(reply.body)).not.toMatch(/eyJ/u);
    void client;
  });

  it('P5-014/P5-042 refuses to mint a session with no licence, and says why', async () => {
    const client = new Client(harness, owner.jar);
    const reply = await client.post(sessionPath());
    expectStatus(reply, 403, 'embed session without licence');
    expect(errorCode(reply)).toBe('ACTIVEPIECES_FEATURE_NOT_LICENSED');
    // The refusal carries no token-shaped string and no vendor detail.
    expect(JSON.stringify(reply.body)).not.toMatch(/eyJ/u);
    expect(JSON.stringify(reply.body)).not.toContain('signature');
    expect(typeof reply.body['requestId'] === 'string' || reply.body['error'] !== undefined).toBe(
      true,
    );
  });

  it('P5-070/P5-081 denies the session route to a read-only workspace member', async () => {
    const viewer = await createActor('viewer');
    // A viewer is a member of the owner's tenant, with read-only scope in the owner's workspace.
    await harness.sql(
      `insert into tenant_memberships (id, tenant_id, user_id, role_id, status)
       values (gen_random_uuid(), $1, $2, 'tenant_member', 'active')`,
      [owner.tenantId, viewer.userId],
      { userId: owner.userId, tenantId: owner.tenantId },
    );
    await harness.sql(
      `insert into workspace_memberships (id, tenant_id, workspace_id, user_id, role_id, status)
       values (gen_random_uuid(), $1, $2, $3, 'workspace_viewer', 'active')`,
      [owner.tenantId, owner.workspaceId, viewer.userId],
      { userId: owner.userId, tenantId: owner.tenantId },
    );

    const client = new Client(harness, viewer.jar);
    // Read is allowed…
    expectStatus(
      await client.get(
        `/tenants/${owner.tenantId}/workspaces/${owner.workspaceId}/activepieces/status`,
      ),
      200,
      'viewer status',
    );
    // …and authoring is not, even though the licence gate would also refuse it. The authorization
    // refusal wins because it happens first, which is what stops a licence ever becoming a bypass.
    const attempt = await client.post(sessionPath());
    expectStatus(attempt, 403, 'viewer embed session');
    expect(errorCode(attempt)).toBe('FORBIDDEN');
  });

  it('P5-131/P5-132 refuses workflow listing under the closed gate, and bounds the query first', async () => {
    const client = new Client(harness, owner.jar);
    const base = `/tenants/${owner.tenantId}/workspaces/${owner.workspaceId}/activepieces`;

    // An out-of-range page size is a validation failure, not a vendor call: the limit is checked
    // before anything is gated, so a client cannot spend the vendor's quota by asking for more.
    const oversized = expectStatus(
      await client.get(`${base}/flows?limit=5000`),
      400,
      'oversized page',
    );
    expect(errorCode(oversized)).toBe('VALIDATION_ERROR');

    const listed = await client.get(`${base}/flows`);
    expectStatus(listed, 403, 'flow listing');
    expect(errorCode(listed)).toBe('ACTIVEPIECES_FEATURE_NOT_LICENSED');
  });

  it('P5-135/P5-120 answer a fabricated id exactly like a plausible one', async () => {
    const client = new Client(harness, owner.jar);
    const base = `/tenants/${owner.tenantId}/workspaces/${owner.workspaceId}/activepieces`;

    const plausible = await client.get(`${base}/flows/abcdefgh12345678`);
    const fabricated = await client.get(`${base}/flows/zzzzzzzz99999999`);
    // Same status and same code: while the gate is closed the answer never depended on the id, so
    // there is no oracle to enumerate with.
    expectStatus(plausible, 403, 'plausible flow id');
    expectStatus(fabricated, 403, 'fabricated flow id');
    expect(errorCode(plausible)).toBe(errorCode(fabricated));

    // A malformed id is refused as input, before any authorization question is asked.
    const malformed = expectStatus(
      await client.get(`${base}/flows/short`),
      400,
      'malformed flow id',
    );
    expect(errorCode(malformed)).toBe('VALIDATION_ERROR');
  });

  it('P5-139/P5-152 cannot activate a workflow, and the refusal names the primary blocker', async () => {
    const client = new Client(harness, owner.jar);
    const path = `/tenants/${owner.tenantId}/workspaces/${owner.workspaceId}/activepieces/flows/abcdefgh12345678/activate`;
    const reply = await client.post(path);
    expectStatus(reply, 409, 'activate');
    // The registry ranks activation's Phase 3 ingress dependency above its licence dependency, because
    // no licence would open activation while the public ingress gate is blocked. The refusal names
    // that dependency rather than the generic licence code, which is the honest answer for *this*
    // capability specifically (`P5-152`).
    expect(errorCode(reply)).toBe('PHASE3_INGRESS_NOT_READY');
    expect(JSON.stringify(reply.body)).not.toMatch(/eyJ/u);
  });

  it('P5-180 requires CSRF for the workflow write routes as well', async () => {
    const bare = await harness
      .http()
      .post(
        `${API}/tenants/${owner.tenantId}/workspaces/${owner.workspaceId}/activepieces/flows/abcdefgh12345678/deactivate`,
      )
      .set('origin', harness.origin)
      .set('cookie', [...owner.jar].map(([name, value]) => `${name}=${value}`).join('; '));
    expect([403, 400]).toContain(bare.status);
  });

  it('P5-153/P5-165 refuses connection metadata and returns no credential field', async () => {
    const client = new Client(harness, owner.jar);
    const reply = await client.get(
      `/tenants/${owner.tenantId}/workspaces/${owner.workspaceId}/activepieces/connections`,
    );
    expectStatus(reply, 403, 'connections');
    expect(errorCode(reply)).toBe('ACTIVEPIECES_FEATURE_NOT_LICENSED');
    // The contract has no field that could carry a secret, and the refusal carries none either.
    expect(JSON.stringify(reply.body)).not.toMatch(
      /access_token|refresh_token|client_secret|auth/iu,
    );
  });
});
