import { describe, expect, it } from 'vitest';
import {
  buildCapabilityRegistry,
  capabilityMap,
  CAPABILITY_IDS,
  refusalFor,
} from '../../src/integrations/activepieces/activepieces.capabilities';
import { parseActivepiecesEnvironment } from '../../src/integrations/activepieces/activepieces.config';
import {
  ActivepiecesAdapter,
  type AdapterDependencies,
} from '../../src/integrations/activepieces/activepieces.adapter';
import type {
  FetchLike,
  HttpResponseLike,
} from '../../src/integrations/activepieces/activepieces.transport';

/**
 * The registry is the answer to "may this build do that?" and the adapter's refusal path is what
 * enforces it. Both are asserted here against the two states that exist in this project today:
 * unlicensed (the real installation) and licensed-and-configured (a reviewed future).
 */

function configFrom(env: Readonly<Record<string, string | undefined>>) {
  const { config, issues } = parseActivepiecesEnvironment(env);
  expect(issues).toEqual([]);
  return config;
}

const ENABLED_EMBED_ENV = {
  ACTIVEPIECES_BASE_URL: 'https://automation.example.test',
  ACTIVEPIECES_PUBLIC_EMBED_URL: 'https://embed.example.test',
  ACTIVEPIECES_EMBED_ENABLED: 'true',
  ACTIVEPIECES_EMBED_SIGNING_KEY_SECRET_REF: 'vault://activepieces/embed-signing-key',
  ACTIVEPIECES_EMBED_SIGNING_KEY_ID: 'key-2026-01',
  ACTIVEPIECES_PROJECT_API_ENABLED: 'true',
  ACTIVEPIECES_API_KEY_SECRET_REF: 'vault://activepieces/api-key',
} as const;

function jsonResponse(payload: unknown, status = 200): HttpResponseLike {
  return {
    status,
    headers: { get: (): string | null => null },
    text: (): Promise<string> => Promise.resolve(JSON.stringify(payload)),
  };
}

function adapter(
  dependencies: Partial<AdapterDependencies> & {
    env: Readonly<Record<string, string | undefined>>;
  },
): ActivepiecesAdapter {
  return new ActivepiecesAdapter({
    config: configFrom(dependencies.env),
    licenceConfirmed: dependencies.licenceConfirmed ?? false,
    ...(dependencies.fetchImpl === undefined ? {} : { fetchImpl: dependencies.fetchImpl }),
  });
}

describe('capability registry', () => {
  it('covers every declared capability exactly once', () => {
    const registry = buildCapabilityRegistry({ config: configFrom({}), licenceConfirmed: false });
    expect(registry.map((entry) => entry.id)).toEqual([...CAPABILITY_IDS]);
    expect(new Set(registry.map((entry) => entry.id)).size).toBe(CAPABILITY_IDS.length);
  });

  it('reports the real installation truthfully: unlicensed embed, blocked activation', () => {
    const registry = buildCapabilityRegistry({
      config: configFrom({ ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080' }),
      licenceConfirmed: false,
    });
    const map = capabilityMap(registry);

    expect(map.embed_session.state).toBe('LICENSE_GATED');
    expect(map.embed_session.reason).toBe('licence_required');
    expect(map.embedded_builder.state).toBe('LICENSE_GATED');
    expect(map.project_provisioning.state).toBe('LICENSE_GATED');
    expect(map.flows_list.state).toBe('LICENSE_GATED');

    // Activation is an infrastructure blocker, not a licence one: the licence is irrelevant while
    // there is no verified public origin.
    expect(map.activation.state).toBe('INFRA_BLOCKED');
    expect(map.activation.reason).toBe('infra_blocked');
    expect(map.webhook_triggers.state).toBe('INFRA_BLOCKED');
    expect(map.production_execution.state).toBe('INFRA_BLOCKED');

    // The two reads the audit verified as available.
    expect(map.instance_health.state).toBe('AVAILABLE');
    expect(map.instance_flags.state).toBe('AVAILABLE');
  });

  it('reports nothing as available when no origin is configured', () => {
    const map = capabilityMap(
      buildCapabilityRegistry({ config: configFrom({}), licenceConfirmed: false }),
    );
    expect(map.instance_health.state).toBe('NOT_CONFIGURED');
    expect(map.instance_flags.state).toBe('NOT_CONFIGURED');
  });

  it('opens embed and project capabilities only when licensed and configured', () => {
    const map = capabilityMap(
      buildCapabilityRegistry({ config: configFrom(ENABLED_EMBED_ENV), licenceConfirmed: true }),
    );
    expect(map.embed_session.state).toBe('AVAILABLE');
    expect(map.embedded_builder.state).toBe('AVAILABLE');
    expect(map.flows_list.state).toBe('AVAILABLE');
    // Built in a later stage, so licensed but honestly not implemented.
    expect(map.run_history.state).toBe('NOT_IMPLEMENTED');
    expect(map.connections.state).toBe('NOT_IMPLEMENTED');
    expect(map.project_provisioning.state).toBe('NOT_IMPLEMENTED');
    // Still blocked by Phase 3.
    expect(map.activation.state).toBe('INFRA_BLOCKED');
  });

  it('maps states to the stable error a caller receives', () => {
    expect(refusalFor(undefined)).toBe('ACTIVEPIECES_CAPABILITY_UNAVAILABLE');
    expect(
      refusalFor({ id: 'embed_session', state: 'AVAILABLE', reason: null, detail: '' }),
    ).toBeNull();
    expect(
      refusalFor({
        id: 'embed_session',
        state: 'LICENSE_GATED',
        reason: 'licence_required',
        detail: '',
      }),
    ).toBe('ACTIVEPIECES_FEATURE_NOT_LICENSED');
    expect(
      refusalFor({ id: 'activation', state: 'INFRA_BLOCKED', reason: 'infra_blocked', detail: '' }),
    ).toBe('PHASE3_INGRESS_NOT_READY');
    expect(
      refusalFor({
        id: 'run_history',
        state: 'NOT_IMPLEMENTED',
        reason: 'not_implemented',
        detail: '',
      }),
    ).toBe('ACTIVEPIECES_CAPABILITY_UNAVAILABLE');
  });
});

describe('adapter', () => {
  it('reports unreachable without throwing when no origin is configured', async () => {
    const health = await adapter({ env: {} }).probe();
    expect(health.reachable).toBe(false);
    expect(health.healthy).toBe(false);
    expect(health.failureCode).toBe('ACTIVEPIECES_UNAVAILABLE');
  });

  it('reports a healthy instance and measures latency', async () => {
    const fetchImpl: FetchLike = () => Promise.resolve(jsonResponse({ status: 'Healthy' }));
    const health = await adapter({
      env: { ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080' },
      fetchImpl,
    }).probe();
    expect(health.healthy).toBe(true);
    expect(health.reachable).toBe(true);
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('reports an unhealthy payload as a failure rather than as healthy', async () => {
    const fetchImpl: FetchLike = () => Promise.resolve(jsonResponse({ status: 'Unhealthy' }));
    const health = await adapter({
      env: { ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080' },
      fetchImpl,
    }).probe();
    expect(health.reachable).toBe(true);
    expect(health.healthy).toBe(false);
    expect(health.failureCode).toBe('ACTIVEPIECES_UNAVAILABLE');
  });

  it('refuses to read flags when the instance is not configured', async () => {
    await expect(adapter({ env: {} }).readFlags()).rejects.toMatchObject({
      code: 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
    });
  });

  it('sanitizes the flags payload and ignores unexpected shapes', async () => {
    const fetchImpl: FetchLike = () =>
      Promise.resolve(
        jsonResponse({
          EDITION: 'ee',
          ENVIRONMENT: 'prod',
          ALLOWED_EMBED_ORIGINS: [],
          SHOW_PROJECT_MEMBERS: false,
          PROJECT_RATE_LIMITER_ENABLED: false,
          UNEXPECTED: { nested: true },
        }),
      );
    const flags = await adapter({
      env: { ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080' },
      fetchImpl,
    }).readFlags();
    expect(flags).toEqual({
      edition: 'ee',
      environment: 'prod',
      allowedEmbedOrigins: [],
      showProjectMembers: false,
      projectRateLimiterEnabled: false,
    });
    expect(JSON.stringify(flags)).not.toContain('UNEXPECTED');
  });

  it('treats a malformed flags payload as an outage, not as an empty success', async () => {
    const fetchImpl: FetchLike = () =>
      Promise.resolve({
        status: 200,
        headers: { get: (): string | null => null },
        text: (): Promise<string> => Promise.resolve('{"EDITION":'),
      });
    await expect(
      adapter({ env: { ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080' }, fetchImpl }).readFlags(),
    ).rejects.toMatchObject({ code: 'ACTIVEPIECES_UNAVAILABLE' });
  });

  it('builds a snapshot that includes the registry, and never promotes a refusal to available', async () => {
    let call = 0;
    const fetchImpl: FetchLike = () => {
      call += 1;
      return Promise.resolve(
        call === 1
          ? jsonResponse({ status: 'Healthy' })
          : jsonResponse({ EDITION: 'ee', ALLOWED_EMBED_ORIGINS: [] }),
      );
    };
    const snapshot = await adapter({
      env: { ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080' },
      fetchImpl,
    }).snapshot();
    expect(snapshot.health.healthy).toBe(true);
    expect(snapshot.flags?.edition).toBe('ee');
    const map = capabilityMap(snapshot.capabilities);
    expect(map.embed_session.state).toBe('LICENSE_GATED');
  });
});
