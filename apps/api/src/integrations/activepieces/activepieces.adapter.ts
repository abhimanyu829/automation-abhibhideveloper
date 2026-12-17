import {
  buildCapabilityRegistry,
  capabilityMap,
  refusalFor,
  type CapabilityEntry,
  type CapabilityId,
} from './activepieces.capabilities';
import type { ActivepiecesConfig } from './activepieces.config';
import { ActivepiecesError } from './activepieces.errors';
import {
  ActivepiecesTransport,
  parseJsonBody,
  type FetchLike,
} from './activepieces.transport';

/**
 * The Activepieces adapter.
 *
 * Stage 5.1 delivers the contract, the gate and the one read this installation permits: health and
 * flags. Everything that would need the enterprise surface is present in the registry as
 * `LICENSE_GATED` and cannot be reached through this class at all — there is no method for it, which
 * is a stronger guarantee than a runtime `if`.
 *
 * Adding a method here is the moment to answer: which verified, licensed operation does it perform,
 * and what does it return when the licence or an earlier phase says no?
 */

export interface AdapterHealth {
  /** Did the configured origin answer at all? */
  readonly reachable: boolean;
  /** Did it answer with a healthy payload? */
  readonly healthy: boolean;
  readonly latencyMs: number;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
}

/** The sanitized subset of `/api/v1/flags` that informs our decisions. */
export interface AdapterFlags {
  readonly edition: string | null;
  readonly environment: string | null;
  readonly allowedEmbedOrigins: readonly string[];
  readonly showProjectMembers: boolean | null;
  readonly projectRateLimiterEnabled: boolean | null;
}

export interface AdapterSnapshot {
  readonly health: AdapterHealth;
  readonly flags: AdapterFlags | null;
  readonly capabilities: readonly CapabilityEntry[];
}

export interface AdapterDependencies {
  readonly config: ActivepiecesConfig;
  readonly licenceConfirmed: boolean;
  /** Test seam. Production passes nothing and the transport uses `globalThis.fetch`. */
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
}

const HEALTH_TIMEOUT_SAFE_PATH = 'health';

export class ActivepiecesAdapter {
  private readonly config: ActivepiecesConfig;
  private readonly licenceConfirmed: boolean;
  private readonly transport: ActivepiecesTransport | null;
  private readonly now: () => number;

  constructor(dependencies: AdapterDependencies) {
    this.config = dependencies.config;
    this.licenceConfirmed = dependencies.licenceConfirmed;
    this.now = dependencies.now ?? (() => Date.now());
    this.transport =
      dependencies.config.baseUrl === null
        ? null
        : new ActivepiecesTransport({
            baseUrl: dependencies.config.baseUrl,
            timeoutMs: dependencies.config.timeoutMs,
            maxResponseBytes: dependencies.config.maxResponseBytes,
            ...(dependencies.fetchImpl === undefined ? {} : { fetchImpl: dependencies.fetchImpl }),
          });
  }

  capabilities(): readonly CapabilityEntry[] {
    return buildCapabilityRegistry({
      config: this.config,
      licenceConfirmed: this.licenceConfirmed,
    });
  }

  /**
   * Probe the instance.
   *
   * Health is the one operation that must work when nothing else does, so probe swallows its own
   * failure into the return value instead of throwing: an operator asking "is it up?" needs an
   * answer even when the answer is no.
   */
  async probe(correlationId: string | null = null): Promise<AdapterHealth> {
    if (this.transport === null) {
      return {
        reachable: false,
        healthy: false,
        latencyMs: 0,
        failureCode: 'ACTIVEPIECES_UNAVAILABLE',
        failureMessage: 'ACTIVEPIECES_BASE_URL is not configured.',
      };
    }

    const startedAt = this.now();
    try {
      const result = await this.transport.read('health', correlationId);
      const payload = parseJsonBody(result.body, correlationId);
      const healthy =
        typeof payload === 'object' &&
        payload !== null &&
        (payload as Record<string, unknown>)['status'] === 'Healthy';
      return {
        reachable: true,
        healthy,
        latencyMs: this.now() - startedAt,
        failureCode: healthy ? null : 'ACTIVEPIECES_UNAVAILABLE',
        failureMessage: healthy ? null : 'Activepieces answered without a healthy status.',
      };
    } catch (error) {
      const failure = error instanceof ActivepiecesError ? error : null;
      return {
        reachable: failure?.code !== 'ACTIVEPIECES_UNAVAILABLE' && failure?.code !== 'ACTIVEPIECES_TIMEOUT',
        healthy: false,
        latencyMs: this.now() - startedAt,
        failureCode: failure?.code ?? 'ACTIVEPIECES_UNAVAILABLE',
        failureMessage: failure?.message ?? 'Activepieces could not be reached.',
      };
    }
  }

  /**
   * Read and sanitize the instance flags.
   *
   * This is the only vendor read Stage 5.1 performs against the live installation, and it is
   * unauthenticated: no credential is used, and no project data is touched. The interesting fields
   * are the ones that decide capability: edition, embed origins, and whether project members are
   * exposed.
   */
  async readFlags(correlationId: string | null = null): Promise<AdapterFlags> {
    this.assertAvailable('instance_flags');
    if (this.transport === null) {
      // Unreachable: `assertAvailable` already refused a missing base URL. Kept explicit so the
      // type narrows without a non-null assertion.
      throw new ActivepiecesError('ACTIVEPIECES_UNAVAILABLE', 'Activepieces is not configured.', { correlationId });
    }

    const result = await this.transport.read('flags', correlationId);
    const payload = parseJsonBody(result.body, correlationId);
    const record = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {};

    const origins = record['ALLOWED_EMBED_ORIGINS'];
    return {
      edition: stringOrNull(record['EDITION']),
      environment: stringOrNull(record['ENVIRONMENT']),
      allowedEmbedOrigins: Array.isArray(origins)
        ? origins.filter((value): value is string => typeof value === 'string')
        : [],
      showProjectMembers: booleanOrNull(record['SHOW_PROJECT_MEMBERS']),
      projectRateLimiterEnabled: booleanOrNull(record['PROJECT_RATE_LIMITER_ENABLED']),
    };
  }

  /** One call for a diagnostics screen: health, flags, and the registry. */
  async snapshot(correlationId: string | null = null): Promise<AdapterSnapshot> {
    const health = await this.probe(correlationId);
    const flags = health.healthy ? await this.readFlagsQuietly(correlationId) : null;
    return { health, flags, capabilities: this.capabilities() };
  }

  private async readFlagsQuietly(correlationId: string | null): Promise<AdapterFlags | null> {
    try {
      return await this.readFlags(correlationId);
    } catch {
      // A diagnostics snapshot reports "could not read flags" as absence. The capability registry
      // already refuses anything that would depend on them.
      return null;
    }
  }

  /**
   * Refuses a call whose capability is not `AVAILABLE`.
   *
   * The error code distinguishes licence from infrastructure from configuration, because those have
   * three different owners and three different fixes (§13).
   */
  private assertAvailable(id: CapabilityId): void {
    const entry = capabilityMap(this.capabilities())[id];
    const refusal = refusalFor(entry);
    if (refusal === null) return;
    throw new ActivepiecesError(refusal === 'PHASE3_INGRESS_NOT_READY' ? 'PHASE3_INGRESS_NOT_READY' : refusal === 'ACTIVEPIECES_FEATURE_NOT_LICENSED' ? 'ACTIVEPIECES_FEATURE_NOT_LICENSED' : 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE', entry?.detail ?? `${HEALTH_TIMEOUT_SAFE_PATH} capability is unavailable.`);
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function booleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}
