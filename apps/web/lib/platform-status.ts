import type { PlatformStatus, ReadinessResponse } from '@saas/contracts';
import type { ApiClient, ApiClientError } from './api-client';

export interface PlatformStatusResult {
  readonly status: PlatformStatus;
  /** The client failure that produced an `unreachable` result, when applicable. */
  readonly failure: ApiClientError | null;
}

/**
 * Maps a readiness document onto the coarse state a browser is allowed to see.
 *
 * Deliberately lossy: dependency names, latencies, and driver messages stay on
 * the server. A public page should never describe internal topology.
 *
 * @param readiness The readiness payload, or `null` when the API was unreachable.
 */
export function mapReadinessToPlatformStatus(readiness: ReadinessResponse | null): PlatformStatus {
  const checkedAt = new Date().toISOString();

  if (readiness === null) {
    return {
      state: 'unreachable',
      healthyDependencies: 0,
      totalDependencies: 0,
      checkedAt,
      apiVersion: null,
    };
  }

  const healthy = readiness.dependencies.filter((dependency) => dependency.status === 'ok').length;

  return {
    state: readiness.status === 'ready' ? 'operational' : 'degraded',
    healthyDependencies: healthy,
    totalDependencies: readiness.dependencies.length,
    checkedAt,
    apiVersion: readiness.version,
  };
}

/** Fetches readiness and reduces it to the browser-safe platform status. */
export async function readPlatformStatus(client: ApiClient): Promise<PlatformStatusResult> {
  const result = await client.getReadiness();

  if (!result.ok) {
    return { status: mapReadinessToPlatformStatus(null), failure: result.error };
  }

  return { status: mapReadinessToPlatformStatus(result.data), failure: null };
}

export const PLATFORM_STATE_LABELS: Readonly<Record<PlatformStatus['state'], string>> = {
  operational: 'All systems operational',
  degraded: 'Degraded — a required service is unavailable',
  unreachable: 'Platform unreachable',
};

export const PLATFORM_STATE_DESCRIPTIONS: Readonly<Record<PlatformStatus['state'], string>> = {
  operational: 'The API is reachable and every required dependency responded successfully.',
  degraded:
    'The API is reachable, but at least one required dependency did not respond successfully.',
  unreachable: 'This browser could not reach the API. No live data is being shown.',
};
