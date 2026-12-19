import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateSync } from 'otplib';
import { Pool } from 'pg';
import { API_V1_PREFIX } from '@saas/contracts';
import { createAuthHarness, TEST_PASSWORD, type AuthHarness } from '../helpers/auth-harness';
import { templatePackage } from '../helpers/template-package';

/**
 * The template marketplace, through the real guards, the real database, and the real object store.
 *
 * What this suite is for: proving that the lifecycle actually works and that the refusals are real
 * refusals — not that a route exists. Three things it deliberately does the slow way:
 *
 *  - **Staff provisioning is out of band.** `platform_staff_memberships` is not writable by the
 *    application role (0004 revoked it so an API process cannot promote itself), so the fixture
 *    writes it with the migration role. A missing `MIGRATION_DATABASE_URL` is a hard failure, never a
 *    silent skip: a suite that skips its own authorization setup proves nothing.
 *  - **MFA is enrolled for real.** `@PlatformStaff()` requires a stepped-up session, so the staff
 *    actor registers, enrols a TOTP factor, and completes the challenge. Faking `auth_level` would
 *    have tested the database instead of the guard.
 *  - **Checksums are verified against stored bytes**, read back through the storage service, so
 *    "the digest matches the row" is an observation rather than an assumption.
 */

const API = API_V1_PREFIX;
const CSRF_HEADER = 'x-csrf-token';

let harness: AuthHarness;
let migrationUrl: string | undefined;

interface Actor {
  readonly label: string;
  readonly email: string;
  readonly userId: string;
  readonly client: Client;
  /** The TOTP seed, when the actor enrolled a factor. Never a database read: it comes from enrolment. */
  readonly seed: string;
}

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, unknown>;
}

class Client {
  constructor(
    private readonly h: AuthHarness,
    private readonly jar: Map<string, string>,
  ) {}

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { origin: this.h.origin };
    if (this.jar.size > 0) {
      headers['cookie'] = [...this.jar].map(([name, value]) => `${name}=${value}`).join('; ');
    }
    const csrf = this.jar.get(this.h.config.auth.csrfCookieName) ?? '';
    if (csrf !== '') {
      headers[CSRF_HEADER] = csrf;
    }
    return headers;
  }

  private absorb(response: { headers: Record<string, unknown> }): void {
    for (const cookie of (response.headers['set-cookie'] ?? []) as string[]) {
      const [pair] = String(cookie).split(';');
      if (pair === undefined) continue;
      const index = pair.indexOf('=');
      if (index <= 0) continue;
      this.jar.set(pair.slice(0, index), pair.slice(index + 1));
    }
  }

  async send(method: 'get' | 'post' | 'patch', path: string, payload?: object): Promise<Reply> {
    const base = this.h.http()[method](`${API}${path}`);
    const pending = base.set(this.headers());
    if (payload !== undefined) {
      pending.send(payload);
    }
    const response = await pending;
    this.absorb(response);
    return {
      status: response.status,
      body: (response.body ?? {}) as Record<string, unknown>,
      headers: response.headers as Record<string, unknown>,
    };
  }

  /** Posts a ZIP package exactly as the browser would: raw bytes, `application/zip`. */
  async upload(path: string, bytes: Buffer): Promise<Reply> {
    const response = await this.h
      .http()
      .post(`${API}${path}`)
      .set(this.headers())
      .set('content-type', 'application/zip')
      .send(bytes);
    this.absorb(response);
    return {
      status: response.status,
      body: (response.body ?? {}) as Record<string, unknown>,
      headers: response.headers as Record<string, unknown>,
    };
  }

  get(path: string): Promise<Reply> {
    return this.send('get', path);
  }

  post(path: string, payload?: object): Promise<Reply> {
    return this.send('post', path, payload);
  }

  patch(path: string, payload?: object): Promise<Reply> {
    return this.send('patch', path, payload);
  }
}

function errorOf(reply: Reply): { code?: string; reason?: string; message?: string } {
  const error = reply.body['error'];
  return typeof error === 'object' && error !== null ? (error as Record<string, string>) : {};
}

function expectStatus(reply: Reply, status: number, label: string): Reply {
  // The envelope goes in the assertion message: "expected 409, got 200" is not a diagnosis.
  expect(reply.status, `${label}: ${JSON.stringify(reply.body).slice(0, 600)}`).toBe(status);
  return reply;
}

function templateBody(slug: string): Record<string, unknown> {
  return {
    slug,
    name: 'Lead router',
    summary: 'Routes inbound leads to the right owner based on region and score.',
    description: 'A starter workflow for teams that receive leads from several channels.',
    category: 'sales',
    tags: ['crm', 'lead-routing'],
    pricing: { type: 'free', amount: null, currency: null, note: 'Included with every plan' },
  };
}

/** Registers, verifies, signs in, and optionally enrols TOTP so the session reaches `mfa` level. */
async function createActor(label: string, options: { mfa: boolean }): Promise<Actor> {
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

  if (!options.mfa) {
    return { label, email, userId, client, seed: '' };
  }

  const enrolment = expectStatus(await client.post('/auth/mfa/enrollment'), 200, `enrol ${label}`);
  const seed = String(enrolment.body['manualEntryKey']);
  const confirmed = await client.post('/auth/mfa/enrollment/confirm', {
    code: generateSync({ secret: seed }),
  });
  expectStatus(confirmed, 200, `confirm enrolment ${label}`);

  // A fresh sign-in stops at the challenge; the challenge response is what elevates the session.
  expectStatus(
    await client.post('/auth/login', { email, password: TEST_PASSWORD }),
    200,
    `re-login ${label}`,
  );
  const verified = await client.post('/auth/mfa/verify', { code: generateSync({ secret: seed }) });
  expectStatus(verified, 200, `mfa step-up ${label}`);
  return { label, email, userId, client, seed };
}

/**
 * Grants a platform staff role out of band.
 *
 * 0004 revokes INSERT on `platform_staff_memberships` from the application role precisely so an API
 * process cannot grant itself platform authority; a fixture that used the app role would fail, and one
 * that used a superuser would silently weaken the test. The migration role is the honest choice.
 */
async function seedPlatformStaff(userId: string, roleId: string): Promise<void> {
  if (migrationUrl === undefined) {
    throw new Error(
      'MIGRATION_DATABASE_URL is required to seed a platform staff fixture (0004 revokes that write from the application role)',
    );
  }
  const admin = new Pool({ connectionString: migrationUrl, max: 2 });
  try {
    await admin.query(`insert into platform_staff_memberships (user_id, role_id) values ($1, $2)`, [
      userId,
      roleId,
    ]);
  } finally {
    await admin.end();
  }
}

/** Rows for one template, read as staff so the row policies allow the read. */
async function templateRows(
  staffUserId: string,
  slug: string,
): Promise<Array<{ id: string; status: string; published_version_id: string | null }>> {
  return harness.sql<{ id: string; status: string; published_version_id: string | null }>(
    'select id, status, published_version_id from automation_templates where slug = $1',
    [slug],
    { userId: staffUserId, tenantId: null },
  );
}

async function versionRows(
  staffUserId: string,
  templateId: string,
): Promise<
  Array<{
    id: string;
    version: string;
    sha256_checksum: string;
    storage_object_key: string;
    validation_status: string;
  }>
> {
  return harness.sql<{
    id: string;
    version: string;
    sha256_checksum: string;
    storage_object_key: string;
    validation_status: string;
  }>(
    'select id, version, sha256_checksum, storage_object_key, validation_status from automation_template_versions where template_id = $1 order by created_at',
    [templateId],
    { userId: staffUserId, tenantId: null },
  );
}

let publisher: Actor;
let readOnlyStaff: Actor;
let challengeStaff: Actor;
let customer: Actor;

/**
 * Every slug carries a run id.
 *
 * The suite runs against the development database, which keeps whatever it published last time; a
 * fixed slug would make the second run fail on "already in use" and teach the wrong lesson. The
 * catalogue is global by design, so repeatability has to come from the names, not from a cleanup
 * that would delete a row a real operator created.
 */
const runId = `t${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

const state: {
  templateId: string;
  slug: string;
  firstVersionId: string;
  firstChecksum: string;
  secondVersionId: string;
  draftOnlySlug: string;
  archivedSlug: string;
} = {
  templateId: '',
  slug: `lead-router-${runId}`,
  firstVersionId: '',
  firstChecksum: '',
  secondVersionId: '',
  draftOnlySlug: `draft-only-${runId}`,
  archivedSlug: `archived-${runId}`,
};

describe('template marketplace', () => {
  beforeAll(async () => {
    // No Activepieces base URL, no licence: exactly the deployment the marketplace must describe.
    harness = await createAuthHarness({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      // The sensitive bucket is shared with the auth flows; this suite performs more uploads and
      // publishes in one run than a browser user would, and hitting the limit here would be testing
      // the limiter instead of the marketplace.
      AUTH_SENSITIVE_RATE_LIMIT_ATTEMPTS: '50',
    });
    // Read after the harness, because the harness loads the repository's environment files.
    migrationUrl = process.env['MIGRATION_DATABASE_URL'];

    publisher = await createActor('publisher', { mfa: true });
    await seedPlatformStaff(publisher.userId, 'platform_super_admin');

    readOnlyStaff = await createActor('support', { mfa: true });
    await seedPlatformStaff(readOnlyStaff.userId, 'platform_support_readonly');

    // A third administrator, used only to observe an un-stepped-up session. It has its own account so
    // the test cannot revoke the publisher's session by signing in again.
    challengeStaff = await createActor('challenge', { mfa: true });
    await seedPlatformStaff(challengeStaff.userId, 'platform_super_admin');

    // A customer is any authenticated user; no platform membership, no MFA.
    customer = await createActor('customer', { mfa: false });
  }, 240_000);

  afterAll(async () => {
    await harness?.close();
  });

  // ── backend lifecycle ───────────────────────────────────────────────────

  it('TPL-01 an authorized staff member creates a draft', async () => {
    const reply = expectStatus(
      await publisher.client.post('/admin/templates', templateBody(state.slug)),
      201,
      'create draft',
    );
    expect(reply.body['slug']).toBe(state.slug);
    expect(reply.body['status']).toBe('draft');
    expect(reply.body['versions']).toEqual([]);
    state.templateId = String(reply.body['id']);

    const rows = await templateRows(publisher.userId, state.slug);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('draft');

    // The draft is invisible in the customer catalogue even for a staff member using the customer API.
    const listed = expectStatus(await customer.client.get('/templates'), 200, 'customer list');
    const slugs = (listed.body['templates'] as Array<{ slug: string }>).map((entry) => entry.slug);
    expect(slugs).not.toContain(state.slug);
  });

  it('TPL-02 a customer is denied every admin operation', async () => {
    const create = await customer.client.post('/admin/templates', templateBody('customer-attempt'));
    expectStatus(create, 403, 'customer create');
    expect(['FORBIDDEN', 'MFA_REQUIRED']).toContain(errorOf(create).code);

    const read = await customer.client.get('/admin/templates');
    expectStatus(read, 403, 'customer admin read');

    const upload = await customer.client.upload(
      `/admin/templates/${state.templateId}/versions`,
      templatePackage({ manifestOverrides: { templateSlug: state.slug } }),
    );
    expectStatus(upload, 403, 'customer upload');

    // Nothing was created by any of those attempts.
    expect(await templateRows(publisher.userId, 'customer-attempt')).toHaveLength(0);
  });

  it('TPL-02 a staff session that stopped at the second-factor challenge is refused', async () => {
    // The same account that can publish, in a fresh browser profile: password accepted, factor not yet
    // presented. The session exists but has not been stepped up, and `@PlatformStaff()` requires the
    // stepped-up level — so the admin surface answers MFA_REQUIRED rather than serving the catalogue.
    const client = new Client(harness, new Map());
    const login = expectStatus(
      await client.post('/auth/login', { email: challengeStaff.email, password: TEST_PASSWORD }),
      200,
      'challenge login',
    );
    expect(login.body['status']).toBe('mfa_required');

    const refused = await client.get('/admin/templates');
    expectStatus(refused, 403, 'challenge admin read');
    expect(errorOf(refused).code).toBe('MFA_REQUIRED');
    // Nothing was served: not an empty list, a refusal.
    expect(refused.body['templates']).toBeUndefined();
  });

  it('TPL-02 completing the challenge is the only difference that grants the admin surface', async () => {
    const client = new Client(harness, new Map());
    expectStatus(
      await client.post('/auth/login', { email: challengeStaff.email, password: TEST_PASSWORD }),
      200,
      'login',
    );
    expectStatus(
      await client.post('/auth/mfa/verify', {
        code: generateSync({ secret: challengeStaff.seed }),
      }),
      200,
      'step-up',
    );

    const allowed = expectStatus(
      await client.get('/admin/templates'),
      200,
      'stepped-up admin read',
    );
    expect(Array.isArray(allowed.body['templates'])).toBe(true);
  });

  it('TPL-02/TPL-19 support staff can read the catalogue but cannot create or publish', async () => {
    const listed = expectStatus(
      await readOnlyStaff.client.get('/admin/templates'),
      200,
      'support list',
    );
    expect(Array.isArray(listed.body['templates'])).toBe(true);

    const create = await readOnlyStaff.client.post(
      '/admin/templates',
      templateBody('support-attempt'),
    );
    expectStatus(create, 403, 'support create');

    const publish = await readOnlyStaff.client.post(
      `/admin/templates/${state.templateId}/publish`,
      {
        versionId: '00000000-0000-0000-0000-000000000000',
      },
    );
    expectStatus(publish, 403, 'support publish');
    expect(errorOf(publish).code).toBe('FORBIDDEN');
  });

  it('TPL-03 a duplicate slug is refused and the original is untouched', async () => {
    const before = await templateRows(publisher.userId, state.slug);
    const reply = await publisher.client.post('/admin/templates', templateBody(state.slug));

    expectStatus(reply, 409, 'duplicate slug');
    expect(errorOf(reply).code).toBe('CONFLICT');
    const after = await templateRows(publisher.userId, state.slug);
    expect(after).toHaveLength(1);
    expect(after[0]?.id).toBe(before[0]?.id);
  });

  it('TPL-03 malformed catalogue metadata is refused with field detail', async () => {
    const reply = await publisher.client.post('/admin/templates', {
      ...templateBody('Bad Slug!'),
      category: 'not a category',
    });

    expectStatus(reply, 400, 'invalid input');
    expect(errorOf(reply).code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(reply.body)).toContain('slug');
  });

  // ── versions, storage, checksums ────────────────────────────────────────

  it('TPL-04 a valid package is stored privately and its checksum recorded', async () => {
    const bytes = templatePackage({ manifestOverrides: { templateSlug: state.slug } });
    const reply = expectStatus(
      await publisher.client.upload(`/admin/templates/${state.templateId}/versions`, bytes),
      201,
      'upload',
    );

    const version = reply.body['version'] as Record<string, unknown>;
    state.firstVersionId = String(version['id']);
    state.firstChecksum = String(version['sha256Checksum']);

    expect(version['validationStatus']).toBe('compatibility_unverified');
    expect(version['workflowFormatStatus']).toBe('unverified');
    expect(version['compressedSizeBytes']).toBe(bytes.byteLength);
    expect(reply.body['publishable']).toBe(true);

    const rows = await versionRows(publisher.userId, state.templateId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sha256_checksum).toBe(state.firstChecksum);
    expect(rows[0]?.storage_object_key).toContain('/templates/');
    expect(rows[0]?.storage_object_key).not.toContain('http');
  });

  it('TPL-23 the stored bytes hash to the recorded digest', async () => {
    const rows = await versionRows(publisher.userId, state.templateId);
    const row = rows[0];
    expect(row).toBeDefined();

    // Read the object back through the storage service (not the filesystem) and hash what is stored.
    const storage = harness.app.get(
      (await import('../../src/templates/template-storage.service')).TemplateStorageService,
    );
    const object = await storage.readVerified(
      String(row?.storage_object_key),
      String(row?.sha256_checksum),
    );
    expect(object.verified).toBe(true);
    expect(object.bytes.byteLength).toBeGreaterThan(0);
  });

  it('TPL-10 publishing an unknown version is refused and leaves the template unpublished', async () => {
    const reply = await publisher.client.post(`/admin/templates/${state.templateId}/publish`, {
      versionId: '11111111-1111-4111-8111-111111111111',
    });

    expectStatus(reply, 404, 'publish unknown version');
    expect(errorOf(reply).code).toBe('TEMPLATE_VERSION_NOT_FOUND');
    const rows = await templateRows(publisher.userId, state.slug);
    expect(rows[0]?.status).toBe('draft');
    expect(rows[0]?.published_version_id).toBeNull();
  });

  it('TPL-11 publishing a validated version moves the pointer and the status together', async () => {
    const reply = expectStatus(
      await publisher.client.post(`/admin/templates/${state.templateId}/publish`, {
        versionId: state.firstVersionId,
      }),
      200,
      'publish',
    );
    expect(reply.body['status']).toBe('published');
    expect(reply.body['publishedVersion']).toBe('1.0.0');

    const rows = await templateRows(publisher.userId, state.slug);
    expect(rows[0]?.status).toBe('published');
    expect(rows[0]?.published_version_id).toBe(state.firstVersionId);
  });

  it('TPL-12 a published version cannot be overwritten: re-upload is refused as immutable', async () => {
    const bytes = templatePackage({ manifestOverrides: { templateSlug: state.slug } });
    const reply = await publisher.client.upload(
      `/admin/templates/${state.templateId}/versions`,
      bytes,
    );

    expectStatus(reply, 409, 'duplicate version');
    expect(errorOf(reply).code).toBe('TEMPLATE_VERSION_IMMUTABLE');

    const rows = await versionRows(publisher.userId, state.templateId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.sha256_checksum).toBe(state.firstChecksum);
  });

  it('TPL-12 a new version is a new row, and the published one keeps its own object', async () => {
    const reply = expectStatus(
      await publisher.client.upload(
        `/admin/templates/${state.templateId}/versions`,
        templatePackage({
          manifestOverrides: { templateSlug: state.slug, version: '1.1.0' },
          workflowOverrides: { displayName: 'Lead router v1.1' },
        }),
      ),
      201,
      'second version',
    );
    state.secondVersionId = String((reply.body['version'] as Record<string, unknown>)['id']);

    const rows = await versionRows(publisher.userId, state.templateId);
    expect(rows).toHaveLength(2);
    const versions = rows.map((row) => row.version).sort();
    expect(versions).toEqual(['1.0.0', '1.1.0']);
    // Distinct objects: a version is immutable because it has its own artifact, not a shared key.
    expect(new Set(rows.map((row) => row.storage_object_key)).size).toBe(2);

    // The published pointer has not moved: publishing 1.1.0 is a separate decision.
    const template = await templateRows(publisher.userId, state.slug);
    expect(template[0]?.published_version_id).toBe(state.firstVersionId);
  });

  it('TPL-12 the database itself refuses to update or delete a version', async () => {
    // No UPDATE/DELETE policy exists on the versions table, so a write affects zero rows. This is the
    // enforcement that survives a service bug, which is why it is asserted directly.
    const updated = await harness.sql<{ id: string }>(
      `update automation_template_versions set version = '9.9.9' where id = $1 returning id`,
      [state.firstVersionId],
      { userId: publisher.userId, tenantId: null },
    );
    expect(updated).toHaveLength(0);

    const deleted = await harness.sql<{ id: string }>(
      `delete from automation_template_versions where id = $1 returning id`,
      [state.firstVersionId],
      { userId: publisher.userId, tenantId: null },
    );
    expect(deleted).toHaveLength(0);

    const rows = await versionRows(publisher.userId, state.templateId);
    expect(rows.map((row) => row.version)).toContain('1.0.0');
  });

  // ── customer catalogue ─────────────────────────────────────────────────

  it('TPL-13/TPL-18 a customer lists the published template and reads only customer-safe fields', async () => {
    const list = expectStatus(await customer.client.get('/templates'), 200, 'customer list');
    const templates = list.body['templates'] as Array<Record<string, unknown>>;
    const entry = templates.find((candidate) => candidate['slug'] === state.slug);
    expect(entry).toBeDefined();
    expect(entry?.['version']).toBe('1.0.0');
    expect(entry?.['deploymentReady']).toBe(false);
    // The summary shape carries no identities or internals.
    expect(Object.keys(entry ?? {})).not.toContain('id');
    expect(Object.keys(entry ?? {})).not.toContain('storageObjectKey');

    const detail = expectStatus(
      await customer.client.get(`/templates/${state.slug}`),
      200,
      'customer detail',
    );
    expect(detail.body['activepiecesMinVersion']).toBe('0.95.0');
    expect(detail.body['requiredPieces']).toContain('@activepieces/piece-slack');
    expect((detail.body['setupInstructions'] as string[]).length).toBeGreaterThan(0);
    expect(detail.body['pricing']).toMatchObject({ type: 'free' });

    const serialized = JSON.stringify(detail.body);
    for (const forbidden of [
      'storageObjectKey',
      'sha256Checksum',
      'created_by_staff_id',
      'validation_summary',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it('TPL-14 a draft slug answers not-found to a customer, revealing nothing', async () => {
    const draft = expectStatus(
      await publisher.client.post('/admin/templates', templateBody(state.draftOnlySlug)),
      201,
      'draft-only template',
    );
    expect(draft.body['status']).toBe('draft');

    const bySlug = await customer.client.get(`/templates/${state.draftOnlySlug}`);
    expectStatus(bySlug, 404, 'customer draft read');
    expect(errorOf(bySlug).code).toBe('TEMPLATE_NOT_FOUND');
    // No echo of the row: the refusal cannot be used to learn that the slug exists.
    expect(JSON.stringify(bySlug.body)).not.toContain(String(draft.body['id']));
  });

  it('TPL-15 search matches name, summary, and tags — published entries only', async () => {
    const byTag = expectStatus(
      await customer.client.get('/templates?query=lead-routing'),
      200,
      'search tag',
    );
    expect((byTag.body['templates'] as Array<{ slug: string }>).map((row) => row.slug)).toContain(
      state.slug,
    );

    const byName = expectStatus(
      await customer.client.get('/templates?query=Lead%20router'),
      200,
      'search name',
    );
    expect((byName.body['templates'] as Array<{ slug: string }>).map((row) => row.slug)).toContain(
      state.slug,
    );

    const miss = expectStatus(
      await customer.client.get('/templates?query=definitely-not-here'),
      200,
      'search miss',
    );
    expect(miss.body['templates']).toEqual([]);
    expect(miss.body['total']).toBe(0);
  });

  it('TPL-16 category filtering and pagination are bounded and consistent', async () => {
    const sales = expectStatus(
      await customer.client.get('/templates?category=sales'),
      200,
      'category',
    );
    for (const entry of sales.body['templates'] as Array<{ category: string }>) {
      expect(entry.category).toBe('sales');
    }

    const empty = expectStatus(
      await customer.client.get('/templates?category=engineering'),
      200,
      'empty category',
    );
    expect(empty.body['templates']).toEqual([]);

    const page = expectStatus(
      await customer.client.get('/templates?page=1&pageSize=1'),
      200,
      'page one',
    );
    expect((page.body['templates'] as unknown[]).length).toBeLessThanOrEqual(1);

    const beyond = expectStatus(
      await customer.client.get('/templates?page=99&pageSize=10'),
      200,
      'page beyond',
    );
    expect(beyond.body['templates']).toEqual([]);
    // The total counts the whole published set, not the returned page.
    expect(Number(beyond.body['total'])).toBeGreaterThanOrEqual(1);
  });

  it('TPL-17 a superseded version is not readable by a customer', async () => {
    // 1.0.0 is published and 1.1.0 exists but is unpublished; both are refused when they are not the
    // pointer, and the shape of the refusal is the same either way.
    const unpublished = await customer.client.get(`/templates/${state.slug}/versions/1.1.0`);
    expectStatus(unpublished, 404, 'unpublished version');
    expect(errorOf(unpublished).code).toBe('TEMPLATE_VERSION_NOT_FOUND');

    const missing = await customer.client.get(`/templates/${state.slug}/versions/7.7.7`);
    expectStatus(missing, 404, 'missing version');

    const current = expectStatus(
      await customer.client.get(`/templates/${state.slug}/versions/1.0.0`),
      200,
      'published version',
    );
    expect(current.body['version']).toBe('1.0.0');
    expect(current.body['requiredPieces']).toContain('@activepieces/piece-slack');
    expect(JSON.stringify(current.body)).not.toContain('storageObjectKey');
  });

  it('TPL-20/TPL-21 an unauthenticated caller reaches no catalogue read', async () => {
    const anonymous = new Client(harness, new Map());

    const list = await anonymous.get('/templates');
    expectStatus(list, 401, 'anonymous list');
    expect(errorOf(list).code).toBe('UNAUTHENTICATED');

    const detail = await anonymous.get(`/templates/${state.slug}`);
    expectStatus(detail, 401, 'anonymous detail');

    // Guessing an object key with no session is answered the same way: there is no route that serves
    // package bytes at all, and the storage bucket is private.
    const guessed = await anonymous.get('/templates/objects/platform/templates/x/y/package.zip');
    expect([401, 404]).toContain(guessed.status);
  });

  it('TPL-22 there is no customer download route, so no signed URL is ever issued', async () => {
    const reply = await customer.client.get(`/templates/${state.slug}/download`);
    expectStatus(reply, 404, 'no download route');

    // The storage service is capable of signing, and nothing in the marketplace calls it for a
    // customer. Asserting the absence here is the honest form of "downloads are not enabled".
    const detail = expectStatus(
      await customer.client.get(`/templates/${state.slug}`),
      200,
      'detail',
    );
    expect(JSON.stringify(detail.body)).not.toMatch(/https?:\/\//u);
  });

  // ── lifecycle tail: unpublish, archive ────────────────────────────────

  it('TPL-24 unpublishing removes the entry from the marketplace and keeps the version history', async () => {
    expectStatus(
      await publisher.client.post(`/admin/templates/${state.templateId}/unpublish`),
      200,
      'unpublish',
    );

    const list = expectStatus(
      await customer.client.get('/templates'),
      200,
      'customer list after unpublish',
    );
    expect(
      (list.body['templates'] as Array<{ slug: string }>).map((row) => row.slug),
    ).not.toContain(state.slug);

    const detail = await customer.client.get(`/templates/${state.slug}`);
    expectStatus(detail, 404, 'customer detail after unpublish');

    // History is intact: both versions remain, and the record of what was published survives.
    const rows = await versionRows(publisher.userId, state.templateId);
    expect(rows).toHaveLength(2);
    const template = await templateRows(publisher.userId, state.slug);
    expect(template[0]?.status).not.toBe('published');
  });

  it('TPL-24 archiving preserves history and refuses further publishes', async () => {
    const archived = expectStatus(
      await publisher.client.post('/admin/templates', templateBody(state.archivedSlug)),
      201,
      'archive candidate',
    );
    const archivedId = String(archived.body['id']);
    expectStatus(
      await publisher.client.upload(
        `/admin/templates/${archivedId}/versions`,
        templatePackage({ manifestOverrides: { templateSlug: state.archivedSlug } }),
      ),
      201,
      'archive upload',
    );
    const [version] = await versionRows(publisher.userId, archivedId);

    expectStatus(
      await publisher.client.post(`/admin/templates/${archivedId}/archive`),
      200,
      'archive',
    );
    const rows = await templateRows(publisher.userId, state.archivedSlug);
    expect(rows[0]?.status).toBe('archived');

    const publish = await publisher.client.post(`/admin/templates/${archivedId}/publish`, {
      versionId: String(version?.id),
    });
    expectStatus(publish, 409, 'publish archived');
    expect(errorOf(publish).code).toBe('INVALID_STATUS_TRANSITION');

    const upload = await publisher.client.upload(
      `/admin/templates/${archivedId}/versions`,
      templatePackage({
        manifestOverrides: { templateSlug: state.archivedSlug, version: '2.0.0' },
      }),
    );
    expectStatus(upload, 409, 'upload to archived');

    // The version that existed before archiving is still there.
    expect(await versionRows(publisher.userId, archivedId)).toHaveLength(1);
  });

  it('TPL-25 a rejected upload leaves no version row and no stored object', async () => {
    const before = await versionRows(publisher.userId, state.templateId);
    const reply = await publisher.client.upload(
      `/admin/templates/${state.templateId}/versions`,
      Buffer.from('not a zip archive', 'utf8'),
    );

    expectStatus(reply, 400, 'invalid upload');
    expect(errorOf(reply).code).toBe('TEMPLATE_PACKAGE_INVALID');
    expect(JSON.stringify(reply.body)).not.toContain('not a zip archive');

    const after = await versionRows(publisher.userId, state.templateId);
    expect(after).toHaveLength(before.length);
  });

  it('TPL-26 two concurrent publishes settle on one consistent pointer', async () => {
    // Re-publish the first version and, at the same time, attempt to publish a version that no longer
    // qualifies. Whatever the interleaving, exactly one row state must survive.
    expectStatus(
      await publisher.client.post(`/admin/templates/${state.templateId}/publish`, {
        versionId: state.firstVersionId,
      }),
      200,
      'republish 1.0.0',
    );

    const [a, b] = await Promise.all([
      publisher.client.post(`/admin/templates/${state.templateId}/publish`, {
        versionId: state.firstVersionId,
      }),
      publisher.client.post(`/admin/templates/${state.templateId}/publish`, {
        versionId: '22222222-2222-4222-8222-222222222222',
      }),
    ]);
    expect([200, 404]).toContain(a.status);
    expect([200, 404]).toContain(b.status);

    const rows = await templateRows(publisher.userId, state.slug);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.published_version_id).toBe(state.firstVersionId);
    expect(rows[0]?.status).toBe('published');
  });

  // ── audit and deployment truth ────────────────────────────────────────

  it('TPL-24 every lifecycle action is audited with the acting administrator', async () => {
    const events = await harness.sql<{
      action: string;
      outcome: string;
      actor_id: string;
      actor_type: string;
    }>(
      `select action, outcome, actor_id, actor_type from audit_events
       where target_id = any($1::text[]) or (target_type = 'automation_template' and target_id = $2)
       order by occurred_at`,
      [[state.firstVersionId, state.secondVersionId], state.templateId],
      // Read as staff: tenant-less audit rows are visible only to platform staff (0005), which is the
      // policy this assertion is relying on rather than working around.
      { userId: publisher.userId, tenantId: null },
    );

    const actions = events.map((event) => event.action);
    for (const expected of [
      'template.created',
      'template.version.uploaded',
      'template.published',
      'template.unpublished',
    ]) {
      expect(actions, `audit trail is missing ${expected}: ${actions.join(',')}`).toContain(
        expected,
      );
    }

    const published = events.find((event) => event.action === 'template.published');
    expect(published?.actor_id).toBe(publisher.userId);
    expect(published?.actor_type).toBe('platform_staff');
    expect(published?.outcome).toBe('success');

    // A rejected upload is recorded as a denial, not silently dropped.
    const denied = events.filter((event) => event.action === 'template.version.rejected');
    expect(denied.length).toBeGreaterThan(0);
    expect(denied[0]?.outcome).toBe('denied');
  });

  it('TPL-27/TPL-28/TPL-29 the deployment preflight refuses and names the blocked capabilities', async () => {
    const reply = expectStatus(
      await customer.client.post(`/templates/${state.slug}/deployment-preflight`),
      200,
      'template preflight',
    );

    expect(reply.body['ready']).toBe(false);
    expect(reply.body['code']).toBe('TEMPLATE_DEPLOYMENT_UNAVAILABLE');
    const blocked = reply.body['blockedCapabilities'] as string[];
    expect(blocked).toContain('PROJECT_PROVISIONING');
    expect(blocked).toContain('WORKFLOW_IMPORT');
    expect(blocked).toContain('ACTIVATION_INGRESS');
    expect(reply.body['message']).toMatch(/not enabled/iu);

    // The same answer arrives from the environment-wide route and from the detail page, because all
    // three read the same registry rather than a cached boolean.
    const global = expectStatus(
      await customer.client.get('/templates/deployment-preflight'),
      200,
      'global preflight',
    );
    expect(global.body).toEqual(reply.body);
    const detail = expectStatus(
      await customer.client.get(`/templates/${state.slug}`),
      200,
      'detail',
    );
    expect(detail.body['deployment']).toEqual(reply.body);

    // A preflight for an unknown template is a 404, not a global capability report.
    const unknown = await customer.client.post('/templates/no-such-template/deployment-preflight');
    expectStatus(unknown, 404, 'unknown preflight');
  });

  it('TPL-31 the marketplace routes are mounted and the existing surface still answers', async () => {
    // A cheap regression sentinel inside this file: the health route, the auth guard, and the admin
    // catalogue all respond in one run, so a wiring change that unmounts a module is visible here.
    expectStatus(await harness.http().get(`${API}/health/live`), 200, 'health');
    expectStatus(
      await publisher.client.get('/admin/templates?page=1&pageSize=5'),
      200,
      'admin list',
    );
    expectStatus(
      await customer.client.get('/templates?page=1&pageSize=5'),
      200,
      'marketplace list',
    );
  });
});
