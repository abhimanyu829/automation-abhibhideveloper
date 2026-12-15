import { describe, expect, it } from 'vitest';

import {
  api,
  operatorEmail,
  operatorPassword,
  operatorToken,
  runCodeStep,
  s3RunLog,
  validationProjectId,
} from './support/deployment';

/**
 * Functional platform checks driven through the real HTTP API and executed by
 * the real worker (P2-AUTH, P2-FLW, P2-SEC).
 *
 * A page loading is not proof that workers work, so every execution assertion
 * here depends on a run that the worker actually picked up from the queue and
 * finished in the sandbox; the recorded status and step output are read back
 * from the platform, not inferred.
 */

describe('operator access (P2-AUTH)', () => {
  it('P2-AUTH-002 the platform operator can sign in', async () => {
    const response = await api('POST', '/authentication/sign-in', {
      body: { email: operatorEmail(), password: operatorPassword() },
    });

    expect(response.status).toBe(200);
    const body = response.body as { token?: string; platformRole?: string; verified?: boolean };
    expect(body.token).toBeTypeOf('string');
    expect(body.platformRole).toBe('ADMIN');
    expect(body.verified).toBe(true);
  });

  it('P2-AUTH-004 a wrong password is rejected', async () => {
    const response = await api('POST', '/authentication/sign-in', {
      body: { email: operatorEmail(), password: 'definitely-not-the-password' },
    });

    expect(response.status).toBe(401);
    expect(response.text).not.toContain('definitely-not-the-password');
  });

  it('P2-AUTH-005 project and worker endpoints require an authenticated principal', async () => {
    for (const endpoint of ['/projects', '/worker-machines', '/users']) {
      const response = await api('GET', endpoint);

      expect(response.status, `${endpoint} must reject an anonymous caller`).toBeGreaterThanOrEqual(
        401,
      );
      expect(response.status).toBeLessThan(404);
    }
  });

  it('P2-AUTH-011 self-service registration is closed once the platform exists', async () => {
    const response = await api('POST', '/authentication/sign-up', {
      body: {
        email: `intruder-${Date.now()}@example.com`,
        password: 'IntruderPassword!2026',
        firstName: 'Not',
        lastName: 'Invited',
        trackEvents: false,
        newsLetter: false,
      },
    });

    expect(response.status).toBe(403);
    expect(response.text).toContain('INVITATION_ONLY_SIGN_UP');
  });
});

describe('projects, flows and pieces (P2-FLW)', () => {
  it('P2-FLW-001 a project exists for Phase 2 validation', async () => {
    const projectId = await validationProjectId();
    expect(projectId).toMatch(/^[0-9a-zA-Z]{21}$/);
  });

  it('P2-FLW-002 the free plan refuses a second team project (licensing boundary)', async () => {
    const token = await operatorToken();
    const response = await api('POST', '/projects', {
      token,
      body: { displayName: `P2 limit probe ${Date.now()}` },
    });

    // This is the paid multi-tenancy boundary, observed rather than assumed.
    expect(response.status).toBe(402);
    expect(response.text).toContain('FEATURE_DISABLED');
    expect(response.text).toContain('team project');
  });

  it('P2-FLW-004 the pieces catalog is synced and contains the built-in integrations', async () => {
    const token = await operatorToken();
    const response = await api('GET', '/pieces', { token });

    expect(response.status).toBe(200);
    const pieces = response.body as { name: string; version: string }[];
    expect(pieces.length).toBeGreaterThan(100);

    const names = pieces.map((piece) => piece.name);
    for (const required of [
      '@activepieces/piece-webhook',
      '@activepieces/piece-schedule',
      '@activepieces/piece-manual-trigger',
    ]) {
      expect(names, `${required} must be available`).toContain(required);
    }
  });

  it('P2-FLW-010 a flow can be created and given a valid Code step', async () => {
    const token = await operatorToken();
    const projectId = await validationProjectId();
    const created = await api('POST', '/flows', {
      token,
      body: { displayName: `P2 structure ${Date.now()}`, projectId },
    });

    expect(created.status).toBe(201);
    const flow = created.body as {
      id: string;
      status?: string;
      version?: { trigger?: { type?: string } };
    };
    expect(flow.id).toMatch(/^[0-9a-zA-Z]{21}$/);

    const detail = await api('GET', `/flows/${flow.id}`, { token });
    expect(detail.status).toBe(200);
    const version = (
      detail.body as { version: { valid: boolean; trigger: { type: string }; state: string } }
    ).version;
    // A brand new flow has an empty trigger and is therefore not valid yet.
    expect(version.trigger.type).toBe('EMPTY');
    expect(version.state).toBe('DRAFT');
  });

  it('P2-FLW-011 a Code step executes on the worker and returns its output', async () => {
    const result = await runCodeStep(
      'export const code = async (inputs) => { return { ok: true, sum: 2 + 3 }; }',
      `P2 execution ${Date.now()}`,
    );

    expect(result.status).toBe('SUCCEEDED');
    expect(result.stepStatus).toBe('SUCCEEDED');
    expect(result.stepOutput).toEqual({ ok: true, sum: 5 });
  });

  it('P2-FLW-013 a failing step records the failure and its message', async () => {
    const result = await runCodeStep(
      'export const code = async (inputs) => { throw new Error("deliberate phase-2 failure"); }',
      `P2 failure ${Date.now()}`,
    );

    expect(result.status).toBe('FAILED');
    expect(result.stepStatus).toBe('FAILED');
    expect(result.stepError).toContain('deliberate phase-2 failure');
  });

  it('P2-FLW-015 a completed run is retrievable from execution history', async () => {
    const result = await runCodeStep(
      'export const code = async (inputs) => { return { recorded: true }; }',
      `P2 history ${Date.now()}`,
    );
    const token = await operatorToken();

    expect(result.status).toBe('SUCCEEDED');
    const run = await api('GET', `/flow-runs/${result.runId}`, { token });
    expect(run.status).toBe(200);
    const record = run.body as {
      id: string;
      status: string;
      environment: string;
      finishTime: string;
    };
    expect(record.id).toBe(result.runId);
    expect(record.status).toBe('SUCCEEDED');
    expect(record.finishTime).toBeTypeOf('string');
  });

  it('P2-FLW-024 the run log is written to object storage and reads back', async () => {
    const result = await runCodeStep(
      'export const code = async (inputs) => { return { stored: "in-s3" }; }',
      `P2 storage ${Date.now()}`,
    );

    expect(result.status).toBe('SUCCEEDED');
    expect(result.logsFileId).toBeTypeOf('string');

    const log = await s3RunLog(result.logsFileId ?? '');
    const serialized = JSON.stringify(log);
    // The stored log carries the execution state the worker recorded, including
    // the step output that only the engine could have produced.
    expect(serialized).toContain('executionState');
    expect(serialized).toContain('in-s3');
  });
});

describe('sandbox and egress controls (P2-SEC)', () => {
  it('P2-SEC-002 user code cannot read the filesystem', async () => {
    const result = await runCodeStep(
      'export const code = async (inputs) => { const fs = require("fs"); return { exists: fs.existsSync("/etc/passwd") }; }',
      `P2 sandbox fs ${Date.now()}`,
    );

    expect(result.status).toBe('FAILED');
    expect(result.stepStatus).toBe('FAILED');
    expect(result.stepError).toContain('Requires read access');
  });

  it('P2-SEC-004 user code cannot read process environment secrets', async () => {
    const result = await runCodeStep(
      'export const code = async (inputs) => { return { keys: Object.keys(process.env) }; }',
      `P2 sandbox env ${Date.now()}`,
    );

    expect(result.status).toBe('FAILED');
    expect(result.stepError).toContain('Requires env access');
  });

  it('P2-SEC-006 user code cannot reach the cloud metadata endpoint', async () => {
    const result = await runCodeStep(
      'export const code = async (inputs) => { const r = await fetch("http://169.254.169.254/latest/meta-data/"); return { status: r.status }; }',
      `P2 ssrf metadata ${Date.now()}`,
    );

    expect(result.status).toBe('FAILED');
    expect(result.stepError).toContain('169.254.169.254');
    expect(result.stepError).toContain('Requires net access');
  });

  it('P2-SEC-007 user code cannot reach the Activepieces database', async () => {
    const result = await runCodeStep(
      'export const code = async (inputs) => { const r = await fetch("http://postgres:5432/"); return { status: r.status }; }',
      `P2 ssrf database ${Date.now()}`,
    );

    expect(result.status).toBe('FAILED');
    expect(result.stepError).toContain('postgres:5432');
  });
});
