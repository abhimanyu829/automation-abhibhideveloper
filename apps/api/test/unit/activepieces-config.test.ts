import { describe, expect, it } from 'vitest';
import type { ConfigIssue } from '../../src/config/parse-env';
import {
  PINNED_ACTIVEPIECES_VERSION,
  PINNED_EMBED_SDK_VERSION,
  parseActivepiecesEnvironment,
} from '../../src/integrations/activepieces/activepieces.config';
import { buildActivepiecesConfig } from '../../src/integrations/activepieces/activepieces.module';

/**
 * Configuration is the first line of the licence gate, so these tests are about defaults rather
 * than about parsing: what happens when the operator says nothing, and what happens when they ask
 * for something the installation cannot give them.
 */

/** The variable names of a set of configuration issues, which is what the assertions compare. */
function variables(issues: readonly ConfigIssue[]): string[] {
  return issues.map((issue) => issue.variable);
}

describe('Activepieces configuration', () => {
  it('defaults every capability to closed when nothing is configured', () => {
    const { config, issues } = parseActivepiecesEnvironment({});
    expect(issues).toEqual([]);
    expect(config.baseUrl).toBeNull();
    expect(config.embedEnabled).toBe(false);
    expect(config.projectApiEnabled).toBe(false);
    expect(config.workflowActivationEnabled).toBe(false);
    expect(config.webhookTriggersEnabled).toBe(false);
    expect(config.scheduledTriggersEnabled).toBe(false);
    expect(config.phase3IngressReady).toBe(false);
    // The pins are constants, not operator input.
    expect(config.expectedVersion).toBe(PINNED_ACTIVEPIECES_VERSION);
    expect(config.sdkVersion).toBe(PINNED_EMBED_SDK_VERSION);
  });

  it('refuses to enable embedding without an origin and a signing key, and forces it off', () => {
    const { config, issues } = parseActivepiecesEnvironment({
      ACTIVEPIECES_BASE_URL: 'https://automation.example.test',
      ACTIVEPIECES_EMBED_ENABLED: 'true',
    });
    expect(variables(issues)).toEqual(
      expect.arrayContaining([
        'ACTIVEPIECES_PUBLIC_EMBED_URL',
        'ACTIVEPIECES_EMBED_SIGNING_KEY_SECRET_REF',
      ]),
    );
    // Configuration that cannot work must not be reported as enabled.
    expect(config.embedEnabled).toBe(false);
  });

  it('accepts embedding once origin and key reference are present', () => {
    const { config, issues } = parseActivepiecesEnvironment({
      ACTIVEPIECES_BASE_URL: 'https://automation.example.test',
      ACTIVEPIECES_PUBLIC_EMBED_URL: 'https://embed.example.test',
      ACTIVEPIECES_EMBED_ENABLED: 'true',
      ACTIVEPIECES_EMBED_SIGNING_KEY_SECRET_REF: 'vault://activepieces/embed-signing-key',
      ACTIVEPIECES_EMBED_SIGNING_KEY_ID: 'key-2026-01',
    });
    expect(issues).toEqual([]);
    expect(config.embedEnabled).toBe(true);
    expect(config.publicEmbedUrl).toBe('https://embed.example.test');
  });

  it('P5-142 refuses activation while Phase 3 gate E is unverified', () => {
    const { config, issues } = parseActivepiecesEnvironment({
      ACTIVEPIECES_BASE_URL: 'https://automation.example.test',
      ACTIVEPIECES_WORKFLOW_ACTIVATION_ENABLED: 'true',
      ACTIVEPIECES_WEBHOOK_TRIGGERS_ENABLED: 'true',
      ACTIVEPIECES_SCHEDULED_TRIGGERS_ENABLED: 'true',
    });
    expect(variables(issues)).toContain('ACTIVEPIECES_WORKFLOW_ACTIVATION_ENABLED');
    expect(config.workflowActivationEnabled).toBe(false);
    expect(config.webhookTriggersEnabled).toBe(false);
    expect(config.scheduledTriggersEnabled).toBe(false);
  });

  it('allows activation only when the Phase 3 dependency is asserted', () => {
    const { config, issues } = parseActivepiecesEnvironment({
      ACTIVEPIECES_BASE_URL: 'https://automation.example.test',
      ACTIVEPIECES_WORKFLOW_ACTIVATION_ENABLED: 'true',
      PHASE3_PUBLIC_INGRESS_READY: 'true',
    });
    expect(issues).toEqual([]);
    expect(config.workflowActivationEnabled).toBe(true);
  });

  it('rejects a base URL that carries a path, credentials, or a query', () => {
    for (const bad of [
      'https://automation.example.test/api/v1',
      'https://user:pass@automation.example.test',
      'https://automation.example.test/?x=1',
    ]) {
      const { issues } = parseActivepiecesEnvironment({ ACTIVEPIECES_BASE_URL: bad });
      expect(variables(issues), bad).toContain('ACTIVEPIECES_BASE_URL');
    }
  });

  it('requires https when a feature is enabled', () => {
    const { issues } = parseActivepiecesEnvironment({
      ACTIVEPIECES_BASE_URL: 'http://automation.internal:8080',
      ACTIVEPIECES_PROJECT_API_ENABLED: 'true',
      ACTIVEPIECES_API_KEY_SECRET_REF: 'vault://activepieces/api-key',
    });
    expect(variables(issues)).toContain('ACTIVEPIECES_BASE_URL');
  });

  it('allows a plaintext origin only while nothing is enabled, which is the local stack', () => {
    const { config, issues } = parseActivepiecesEnvironment({
      ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080',
    });
    expect(issues).toEqual([]);
    expect(config.baseUrl).toBe('http://127.0.0.1:8080');
  });

  it('rejects floating SDK and server versions', () => {
    for (const floating of ['latest', '^0.17.0', '0.17.x', '0.17']) {
      const { issues } = parseActivepiecesEnvironment({ ACTIVEPIECES_EMBED_SDK_VERSION: floating });
      expect(variables(issues), floating).toContain('ACTIVEPIECES_EMBED_SDK_VERSION');
    }
  });

  it('rejects switch values it does not understand rather than guessing', () => {
    for (const value of ['1', 'yes', 'on', 'TRUE!', 'false ']) {
      const { issues } = parseActivepiecesEnvironment({ ACTIVEPIECES_EMBED_ENABLED: value });
      const trimmed = value.trim().toLowerCase();
      if (trimmed === 'true' || trimmed === 'false') {
        expect(issues, value).toEqual([]);
      } else {
        expect(variables(issues), value).toContain('ACTIVEPIECES_EMBED_ENABLED');
      }
    }
  });

  it('bounds the timeout so a vendor cannot hold a request open', () => {
    expect(
      variables(parseActivepiecesEnvironment({ ACTIVEPIECES_TIMEOUT_MS: '0' }).issues),
    ).toContain('ACTIVEPIECES_TIMEOUT_MS');
    expect(
      variables(parseActivepiecesEnvironment({ ACTIVEPIECES_TIMEOUT_MS: '600000' }).issues),
    ).toContain('ACTIVEPIECES_TIMEOUT_MS');
  });

  it('treats a secret reference containing whitespace as a pasted secret', () => {
    const { issues } = parseActivepiecesEnvironment({
      ACTIVEPIECES_API_KEY_SECRET_REF: 'sk live abcdef 12345',
    });
    expect(variables(issues)).toContain('ACTIVEPIECES_API_KEY_SECRET_REF');
  });
});

describe('startup validation', () => {
  it('P5-223 refuses to boot when a requested feature cannot work', () => {
    let message = '';
    try {
      buildActivepiecesConfig({ ACTIVEPIECES_EMBED_ENABLED: 'true' });
    } catch (error) {
      message = (error as Error).message;
    }
    // The failure must name the variable an operator has to fix, and must not carry a value.
    expect(message).toMatch(/Invalid Activepieces configuration/u);
    expect(message).toContain('ACTIVEPIECES_BASE_URL');
    expect(message).not.toMatch(/https?:\/\//u);
  });

  it('boots with the licence gate closed by default', () => {
    const resolved = buildActivepiecesConfig({
      ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080',
    });
    expect(resolved.licenceConfirmed).toBe(false);
    expect(resolved.config.baseUrl).toBe('http://127.0.0.1:8080');
  });

  it('confirms the licence only when both gate keys are set', () => {
    const resolved = buildActivepiecesConfig({
      ACTIVEPIECES_BASE_URL: 'http://127.0.0.1:8080',
      AP_INTEGRATION_MODE: 'enabled',
      AP_INTEGRATION_LICENCE_CONFIRMED: 'true',
    });
    expect(resolved.licenceConfirmed).toBe(true);
  });
});
