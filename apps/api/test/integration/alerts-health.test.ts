import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AlertService } from '../../src/observability/alert.service';
import { startTestApplication, type TestApplication } from '../helpers/test-app';

const WEBHOOK = 'https://hooks.example.com/services/T000/B000/very-secret-path';

let degraded: TestApplication;
let raise: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  // Storage is unreachable but startup still succeeds, so readiness is genuinely degraded.
  // ALERT_WEBHOOK_URL must be https, so delivery is observed by spying AlertService.raise.
  degraded = await startTestApplication({
    STORAGE_ENDPOINT: 'http://127.0.0.1:1',
    STORAGE_AUTO_CREATE_BUCKET: 'false',
    ENABLE_API_DOCS: 'false',
    ENABLE_DIAGNOSTICS: 'true',
    ALERT_WEBHOOK_URL: WEBHOOK,
  });
  const alerts = degraded.app.get(AlertService, { strict: false });
  raise = vi.spyOn(alerts, 'raise').mockResolvedValue('delivered');
}, 180_000);

afterAll(async () => {
  await degraded.close();
});

describe('alerting and health', () => {
  it('keeps liveness 200 and raises DEPENDENCY_DOWN when readiness has a failing dependency', async () => {
    await degraded.http().get('/api/v1/health/live').expect(200);
    await degraded.http().get('/api/v1/health/ready').expect(503);
    expect(raise).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'DEPENDENCY_DOWN',
        severity: 'critical',
        component: 'storage',
      }),
    );
    await degraded.http().get('/api/v1/health/live').expect(200);
  });

  it('diagnostics shows alerting.configured and pool counts without the webhook URL', async () => {
    const response = await degraded.http().get('/api/v1/health/diagnostics').expect(200);
    expect(response.body.alerting).toEqual({ configured: true });
    expect(response.body.pool).toEqual({
      total: expect.any(Number),
      idle: expect.any(Number),
      waiting: expect.any(Number),
    });
    const body = JSON.stringify(response.body);
    expect(body).not.toContain('hooks.example.com');
    expect(body).not.toContain('very-secret-path');
    expect(degraded.logs.text()).not.toContain('very-secret-path');
  });
});
