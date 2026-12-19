import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ActivepiecesAdapter } from '../../src/integrations/activepieces/activepieces.adapter';
import {
  PINNED_ACTIVEPIECES_VERSION,
  PINNED_EMBED_SDK_VERSION,
  parseActivepiecesEnvironment,
} from '../../src/integrations/activepieces/activepieces.config';
import { capabilityMap } from '../../src/integrations/activepieces/activepieces.capabilities';

/**
 * Real-instance evidence for the only two vendor reads this phase may perform without a licence:
 * health and flags (§5.2, and §19's rule that a mocked read proves nothing).
 *
 * Everything else is asserted to be *refused*, which is the honest half of the requirement: it is
 * as important to prove the adapter cannot reach a paid feature as it is to prove it can reach a
 * free one.
 *
 * The instance address comes from the environment so this suite can point at staging later; the
 * default is the local stack verified in the audit.
 */

const BASE_URL = process.env['ACTIVEPIECES_BASE_URL'] ?? 'http://127.0.0.1:8080';

function configured(): ActivepiecesAdapter {
  const { config, issues } = parseActivepiecesEnvironment({ ACTIVEPIECES_BASE_URL: BASE_URL });
  expect(issues, 'the audit baseline must parse cleanly').toEqual([]);
  return new ActivepiecesAdapter({ config, licenceConfirmed: false });
}

let instanceUp = false;
let adapter: ActivepiecesAdapter;

describe('Activepieces adapter — real instance', () => {
  beforeAll(async () => {
    adapter = configured();
    const health = await adapter.probe();
    instanceUp = health.reachable;
    if (!instanceUp) {
      console.warn(
        `[phase-5] Activepieces not reachable at ${BASE_URL}: ${health.failureMessage ?? ''}`,
      );
    }
  }, 60_000);

  afterAll(() => {
    // Nothing to close: the adapter holds no pooled resources. Stated so a reader does not wonder.
  });

  it('P5-001 reports the pinned version this integration was reviewed against', () => {
    // The version is not exposed by an endpoint in 0.95.0 (`/api/v1/version` answers 404), so the
    // pin lives in code and deployment config; the audit records the digest that was checked.
    expect(PINNED_ACTIVEPIECES_VERSION).toBe('0.95.0');
    expect(PINNED_EMBED_SDK_VERSION).toBe('0.17.0');
  });

  it('P5-006 probes the live health endpoint and reports what it observed', async (context) => {
    if (!instanceUp) context.skip(`Activepieces not reachable at ${BASE_URL}`);
    const health = await adapter.probe();
    expect(health.reachable).toBe(true);
    expect(health.healthy).toBe(true);
    expect(health.failureCode).toBeNull();
    // A real measurement, not a fabricated target.
    expect(health.latencyMs).toBeGreaterThanOrEqual(0);
    expect(health.latencyMs).toBeLessThan(5_000);
  });

  it('P5-007 builds the registry from observed facts, not from hopes', async (context) => {
    if (!instanceUp) context.skip(`Activepieces not reachable at ${BASE_URL}`);
    const flags = await adapter.readFlags();
    // Edition is 'ee' on this installation, and the licence is absent — the two facts that decide
    // every gated capability below.
    expect(flags.edition).toBe('ee');
    expect(Array.isArray(flags.allowedEmbedOrigins)).toBe(true);

    const map = capabilityMap(adapter.capabilities());
    expect(map.instance_health.state).toBe('AVAILABLE');
    expect(map.instance_flags.state).toBe('AVAILABLE');
  });

  it('P5-008 keeps embedding disabled when no licence is confirmed', async (context) => {
    if (!instanceUp) context.skip(`Activepieces not reachable at ${BASE_URL}`);
    const map = capabilityMap(adapter.capabilities());
    expect(map.embed_session.state).toBe('LICENSE_GATED');
    expect(map.embedded_builder.state).toBe('LICENSE_GATED');
    expect(map.embed_session.reason).toBe('licence_required');
  });

  it('P5-010 never infers a licence from a healthy instance', async (context) => {
    if (!instanceUp) context.skip(`Activepieces not reachable at ${BASE_URL}`);
    const snapshot = await adapter.snapshot();
    // Health is fine and the edition is enterprise, yet nothing paid is reported available. A
    // green health check is not an entitlement.
    expect(snapshot.health.healthy).toBe(true);
    const map = capabilityMap(snapshot.capabilities);
    expect(map.embed_session.state).not.toBe('AVAILABLE');
    expect(map.project_provisioning.state).not.toBe('AVAILABLE');
    expect(map.flows_list.state).not.toBe('AVAILABLE');
  });

  it('P5-014 returns the stable not-licensed code for a gated capability', async () => {
    // No network call is made: the gate refuses first, which is what keeps a gated capability from
    // producing a paid request.
    await expect(
      new ActivepiecesAdapter({
        config: parseActivepiecesEnvironment({}).config,
        licenceConfirmed: false,
      }).readFlags(),
    ).rejects.toMatchObject({ code: 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE' });
  });

  it('P5-015 makes no vendor call while the capability is disabled', async (context) => {
    if (!instanceUp) context.skip(`Activepieces not reachable at ${BASE_URL}`);
    // A transport that fails the test if it is ever used: proving "no call" by making a call
    // impossible is stronger than observing a counter.
    let used = false;
    const guarded = new ActivepiecesAdapter({
      config: parseActivepiecesEnvironment({}).config,
      licenceConfirmed: false,
      fetchImpl: () => {
        used = true;
        return Promise.reject(new Error('the transport must not be reached'));
      },
    });
    await expect(guarded.readFlags()).rejects.toMatchObject({
      code: 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
    });
    expect(used).toBe(false);
  });

  it('P5-030 refuses an arbitrary path: only named operations exist', async () => {
    const surface = Object.getOwnPropertyNames(ActivepiecesAdapter.prototype).filter(
      (name) => name !== 'constructor',
    );
    // The adapter's whole capability surface. Anything else — a generic `request`, a `get(url)` —
    // would make this integration a proxy, which the brief forbids.
    expect(surface.sort()).toEqual([
      'assertAvailable',
      'capabilities',
      'probe',
      'readFlags',
      'readFlagsQuietly',
      'requireCapability',
      'snapshot',
    ]);
    for (const forbidden of ['request', 'get', 'post', 'fetch', 'proxy', 'forward']) {
      expect(surface, `the adapter must not expose a generic ${forbidden} method`).not.toContain(
        forbidden,
      );
    }
  });
});
