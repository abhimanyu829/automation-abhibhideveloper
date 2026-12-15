import { describe, expect, it, vi } from 'vitest';
import type { ReadinessResponse } from '@saas/contracts';
import { mapReadinessToPlatformStatus } from '@/lib/platform-status';

function readiness(overrides: Partial<ReadinessResponse> = {}): ReadinessResponse {
  return {
    status: 'ready',
    service: 'saas-api',
    version: '0.1.0',
    environment: 'test',
    uptimeSeconds: 10,
    timestamp: '2026-01-01T00:00:00.000Z',
    dependencies: [
      { name: 'database', status: 'ok', latencyMs: 3, message: null },
      { name: 'redis', status: 'ok', latencyMs: 2, message: null },
      { name: 'storage', status: 'ok', latencyMs: 5, message: null },
    ],
    ...overrides,
  } as ReadinessResponse;
}

describe('platform status mapping (P1-WEB)', () => {
  it('P1-WEB-005 maps a ready platform onto the operational state', () => {
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));

    const status = mapReadinessToPlatformStatus(readiness());

    expect(status.state).toBe('operational');
    expect(status.healthyDependencies).toBe(3);
    expect(status.totalDependencies).toBe(3);
    expect(status.apiVersion).toBe('0.1.0');
    vi.useRealTimers();
  });

  it('P1-WEB-006 maps a not-ready platform onto the degraded state', () => {
    const status = mapReadinessToPlatformStatus(
      readiness({
        status: 'not_ready',
        dependencies: [
          { name: 'database', status: 'ok', latencyMs: 3, message: null },
          { name: 'redis', status: 'error', latencyMs: null, message: 'unavailable' },
        ],
      }),
    );

    expect(status.state).toBe('degraded');
    expect(status.healthyDependencies).toBe(1);
    expect(status.totalDependencies).toBe(2);
  });

  it('P1-WEB-006 describes an unreachable platform without inventing data', () => {
    const status = mapReadinessToPlatformStatus(null);

    expect(status.state).toBe('unreachable');
    expect(status.healthyDependencies).toBe(0);
    expect(status.totalDependencies).toBe(0);
    expect(status.apiVersion).toBeNull();
  });

  it('P1-WEB-006 never exposes dependency names or messages to the browser', () => {
    const status = mapReadinessToPlatformStatus(readiness());

    expect(JSON.stringify(status)).not.toContain('database');
    expect(JSON.stringify(status)).not.toContain('latencyMs');
  });
});
