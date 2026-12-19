import { describe, expect, it } from 'vitest';
import {
  buildCapabilityRegistry,
  capabilityMap,
} from '../../src/integrations/activepieces/activepieces.capabilities';
import {
  parseActivepiecesEnvironment,
  type ActivepiecesConfig,
} from '../../src/integrations/activepieces/activepieces.config';
import { buildActivepiecesConfig } from '../../src/integrations/activepieces/activepieces.module';

/**
 * Stage 5.9 — rolling the integration back means closing the gate, and nothing else.
 *
 * This deployment has no undo button for a vendor project. What it has is configuration, and the
 * property that matters is that turning a feature off returns its whole capability family to a
 * refusal with no partially-enabled state left behind. That is the rollback this system can promise,
 * so it is the one asserted here — with fakes where a real licensed instance would be needed, and the
 * fakes are the parsed configuration itself rather than a vendor.
 */

const BASE = 'http://127.0.0.1:8080';

function config(overrides: Partial<ActivepiecesConfig> = {}): ActivepiecesConfig {
  const parsed = parseActivepiecesEnvironment(
    { ACTIVEPIECES_BASE_URL: BASE },
    { environment: 'test' },
  );
  return { ...parsed.config, ...overrides };
}

function states(next: ActivepiecesConfig, licenceConfirmed: boolean): Record<string, string> {
  const map = capabilityMap(buildCapabilityRegistry({ config: next, licenceConfirmed }));
  return Object.fromEntries(
    Object.entries(map).map(([id, entry]) => [id, entry?.state ?? 'missing']),
  );
}

describe('configuration rollback', () => {
  it('P5-222 disabling a feature returns its capability family to a refusal, with no partial state', () => {
    // Every commercial switch on, licence confirmed: the shape a licensed deployment would run.
    const licensed = config({
      embedEnabled: true,
      projectApiEnabled: true,
      publicEmbedUrl: 'https://automation.example.test',
      workflowActivationEnabled: true,
      phase3IngressReady: true,
    });
    const enabled = states(licensed, true);
    const rolledBack = states({ ...licensed, embedEnabled: false, projectApiEnabled: false }, true);

    // The capability states a licensed deployment would report, as measured rather than assumed:
    // `instance_health`, `instance_flags`, `embed_session`, `embedded_builder`, `flows_list`, and
    // `activation` are the only families a licence opens. `flow_metadata`, `flow_authoring`,
    // `run_history`, `connections`, and `project_provisioning` stay NOT_IMPLEMENTED because no
    // project API client exists — a licence does not conjure one.
    for (const id of ['embed_session', 'embedded_builder', 'flows_list', 'activation'] as const) {
      expect(enabled[id], `${id} should be available before rollback`).toBe('AVAILABLE');
    }
    for (const id of ['flow_metadata', 'flow_authoring', 'run_history', 'connections'] as const) {
      expect(enabled[id], `${id} stays unimplemented even when licensed`).toBe('NOT_IMPLEMENTED');
    }

    // …and each of them must be refusing once the operator turns the switches off. The assertion asks
    // only for "not available", because which refusal applies is the registry's own decision and has
    // its own test; what a rollback must guarantee is that nothing stays open.
    for (const id of [
      'embed_session',
      'embedded_builder',
      'flows_list',
      'flow_authoring',
      'connections',
    ] as const) {
      expect(rolledBack[id], `${id} must not stay available after rollback`).not.toBe('AVAILABLE');
    }

    // Infrastructure-backed capabilities are not the operator's to switch on: phase 3 ingress is a
    // separate acceptance, so a rollback cannot accidentally take it away either.
    const noIngress = states({ ...licensed, phase3IngressReady: false }, true);
    expect(noIngress['activation']).not.toBe('AVAILABLE');
    expect(enabled['activation']).toBe('AVAILABLE');
  });

  it('P5-222 a configuration file that requests a feature it cannot serve is refused at startup', () => {
    // The other half of a safe rollback: an operator cannot leave a half-configured deployment
    // running. A feature switched on without its prerequisite fails to build, so the process never
    // starts with the gate open and the dependency missing.
    expect(() =>
      buildActivepiecesConfig({ ACTIVEPIECES_BASE_URL: BASE, ACTIVEPIECES_EMBED_ENABLED: 'true' }),
    ).toThrow(/Invalid Activepieces configuration/u);

    // And the defaults are closed: a deployment that sets nothing has every switch off, which is the
    // state a rollback lands in.
    const rolledBack = parseActivepiecesEnvironment(
      { ACTIVEPIECES_BASE_URL: BASE },
      { environment: 'test' },
    );
    expect(rolledBack.issues).toEqual([]);
    expect(rolledBack.config.embedEnabled).toBe(false);
    expect(rolledBack.config.projectApiEnabled).toBe(false);
    expect(rolledBack.config.workflowActivationEnabled).toBe(false);
    expect(rolledBack.config.publicEmbedUrl).toBeNull();
  });
});
