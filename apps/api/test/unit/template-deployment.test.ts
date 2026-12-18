import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_IDS,
  capabilityMap,
  type CapabilityEntry,
  type CapabilityId,
  type CapabilityState,
} from '../../src/integrations/activepieces/activepieces.capabilities';
import { TemplateDeploymentService } from '../../src/templates/template-deployment.service';

/**
 * The deployment preflight, exercised as a pure function.
 *
 * The point of these tests is that the answer is *derived*: the same code path produces "ready" when
 * the registry says the capabilities are available, and "blocked" when it does not. A hardcoded
 * `ready: false` would pass the second test and fail the first, which is exactly the failure mode the
 * brief calls out ("must come from live capability state, not hardcoded assumptions").
 */

const DETAIL = 'test fixture detail';

/** A registry where every capability has the given state, with named overrides. */
function registryOf(
  base: CapabilityState,
  overrides: Partial<Record<CapabilityId, CapabilityState>> = {},
): Readonly<Record<CapabilityId, CapabilityEntry>> {
  return capabilityMap(
    CAPABILITY_IDS.map((id) => ({
      id,
      state: overrides[id] ?? base,
      reason: null,
      detail: DETAIL,
    })),
  );
}

describe('TEMPLATE-DEPLOYMENT', () => {
  it('TPL-27 reports not-ready when project provisioning is licence gated, and names the gate', () => {
    const result = TemplateDeploymentService.evaluate(
      registryOf('NOT_IMPLEMENTED', { project_provisioning: 'LICENSE_GATED' }),
    );

    expect(result.ready).toBe(false);
    expect(result.code).toBe('TEMPLATE_DEPLOYMENT_UNAVAILABLE');
    expect(result.blockedCapabilities).toContain('LICENCE');
    expect(result.blockedCapabilities).toContain('PROJECT_PROVISIONING');
    // The message explains the refusal instead of implying the feature is queued or coming.
    expect(result.message).toMatch(/not enabled/iu);
    expect(result.message).not.toMatch(/queued|pending|will be deployed|deploying/iu);
  });

  it('TPL-28 reports the missing import path separately from the licence gate', () => {
    const result = TemplateDeploymentService.evaluate(
      registryOf('NOT_IMPLEMENTED', { project_provisioning: 'AVAILABLE' }),
    );

    expect(result.ready).toBe(false);
    // No licence blocker once provisioning is available, but the import operation is still absent.
    expect(result.blockedCapabilities).not.toContain('LICENCE');
    expect(result.blockedCapabilities).not.toContain('PROJECT_PROVISIONING');
    expect(result.blockedCapabilities).toEqual(['WORKFLOW_IMPORT', 'ACTIVATION_INGRESS']);
  });

  it('TPL-29 reports the activation/ingress gate on its own when everything else is available', () => {
    const result = TemplateDeploymentService.evaluate(
      registryOf('AVAILABLE', { activation: 'INFRA_BLOCKED' }),
    );

    expect(result.ready).toBe(false);
    expect(result.blockedCapabilities).toEqual(['ACTIVATION_INGRESS']);
  });

  it('TPL-30 becomes ready when the registry says every required capability is available', () => {
    const result = TemplateDeploymentService.evaluate(registryOf('AVAILABLE'));

    expect(result.ready).toBe(true);
    expect(result.code).toBeNull();
    expect(result.blockedCapabilities).toEqual([]);
  });

  it('TPL-30 names every blocked link rather than stopping at the first, without duplicates', () => {
    const result = TemplateDeploymentService.evaluate(registryOf('LICENSE_GATED'));

    expect(result.blockedCapabilities).toEqual([
      'LICENCE',
      'PROJECT_PROVISIONING',
      'WORKFLOW_IMPORT',
      'ACTIVATION_INGRESS',
    ]);
    expect(new Set(result.blockedCapabilities).size).toBe(result.blockedCapabilities.length);
  });

  it('TPL-30 treats an absent capability as blocked instead of assuming availability', () => {
    // A registry missing an entry must fail closed: "we cannot tell" is not "yes".
    const partial = { ...registryOf('AVAILABLE') } as Record<string, CapabilityEntry>;
    delete partial['flow_authoring'];

    const result = TemplateDeploymentService.evaluate(
      partial as unknown as ReturnType<typeof registryOf>,
    );

    expect(result.ready).toBe(false);
    expect(result.blockedCapabilities).toEqual(['WORKFLOW_IMPORT']);
  });
});
