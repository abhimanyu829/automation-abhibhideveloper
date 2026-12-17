import { describe, expect, it } from 'vitest';
import {
  AUTOMATION_BLOCKED_REASONS,
  assertAutomationProvisioningAllowed,
  AutomationCapabilityDisabledError,
  evaluateAutomationCapability,
  readAutomationCapability,
} from '../../src/tenancy/automation-capability';

/**
 * The capability gate's closed direction.
 *
 * Stage 0 established that every provisioning path is unavailable (no licence, plan limit, no
 * ingress), and the owner's instruction is that such a capability is gated server-side. These
 * tests exist to make "closed" the behaviour a regression has to break loudly, and to prove the
 * gate is a decision rather than a wall: the open state is reachable, and reachable only through
 * two deliberate configuration keys.
 */
describe('automation capability gate', () => {
  it('is closed when nothing is configured', () => {
    const decision = evaluateAutomationCapability({ mode: undefined, licenceConfirmed: undefined });
    expect(decision).toEqual({
      enabled: false,
      mode: 'disabled',
      reason: 'not_configured',
      provisioningImplemented: false,
    });
  });

  it('treats an unrecognised mode as disabled rather than guessing', () => {
    // An operator may write ENABLED; case and surrounding whitespace are normalised on purpose.
    // What must never open the gate is a word that is not in the vocabulary.
    for (const mode of ['enabled-but-typo', 'on', 'true', '', '  ', 'provision']) {
      const decision = evaluateAutomationCapability({ mode, licenceConfirmed: 'true' });
      expect(decision.enabled, `mode ${JSON.stringify(mode)} must stay closed`).toBe(false);
    }
    expect(
      evaluateAutomationCapability({ mode: ' ENABLED ', licenceConfirmed: 'true' }).enabled,
    ).toBe(true);
  });

  it('refuses provisioning when the deployment opted in but no licence confirmation exists', () => {
    const decision = evaluateAutomationCapability({ mode: 'enabled', licenceConfirmed: undefined });
    expect(decision.enabled).toBe(false);
    expect(decision.reason).toBe('licence_required');
    expect(decision.mode).toBe('enabled');
  });

  it('treats a falsy licence confirmation as absent', () => {
    for (const licence of ['false', '0', 'no', '', 'later']) {
      const decision = evaluateAutomationCapability({ mode: 'enabled', licenceConfirmed: licence });
      expect(decision.enabled, `licence ${JSON.stringify(licence)} must not open the gate`).toBe(
        false,
      );
      expect(decision.reason).toBe('licence_required');
    }
  });

  it('opens only with both keys, and still reports that provisioning is unimplemented', () => {
    const decision = evaluateAutomationCapability({ mode: 'enabled', licenceConfirmed: 'true' });
    expect(decision.enabled).toBe(true);
    expect(decision.reason).toBeNull();
    // Stage 1 ships the gate and the contract, not the adapter. An open gate that claimed to be
    // implemented would let a later stage assume provisioning works because config says so.
    expect(decision.provisioningImplemented).toBe(false);
  });

  it('keeps read_only closed for provisioning even with licence confirmation', () => {
    const decision = evaluateAutomationCapability({ mode: 'read_only', licenceConfirmed: 'true' });
    expect(decision.enabled).toBe(false);
    // read_only lets a future adapter read status; it is not a provisioning permission. The
    // reason is the mode, not the licence, because a licensed deployment still may not write.
    expect(decision.reason).toBe('not_configured');
    expect(decision.mode).toBe('read_only');

    const unlicensed = evaluateAutomationCapability({
      mode: 'read_only',
      licenceConfirmed: undefined,
    });
    expect(unlicensed.enabled).toBe(false);
    expect(unlicensed.reason).toBe('licence_required');
  });

  it('refuses provisioning while closed, naming the reason and the mode', () => {
    const decision = evaluateAutomationCapability({ mode: undefined, licenceConfirmed: undefined });
    let thrown: unknown;
    try {
      assertAutomationProvisioningAllowed(decision);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(AutomationCapabilityDisabledError);
    const error = thrown as AutomationCapabilityDisabledError;
    expect(error.code).toBe('FEATURE_DISABLED');
    expect(error.detail.reason).toBe('not_configured');
    expect(error.detail.mode).toBe('disabled');
  });

  it('still refuses when the gate is open, because no adapter exists yet', () => {
    const decision = evaluateAutomationCapability({ mode: 'enabled', licenceConfirmed: 'true' });
    expect(() => assertAutomationProvisioningAllowed(decision)).toThrow(
      AutomationCapabilityDisabledError,
    );
  });

  it('reads the two variables by name and nothing else', () => {
    const asked: string[] = [];
    const decision = readAutomationCapability((name) => {
      asked.push(name);
      return name === 'AP_INTEGRATION_MODE' ? 'disabled' : undefined;
    });
    expect(asked).toEqual(['AP_INTEGRATION_MODE', 'AP_INTEGRATION_LICENCE_CONFIRMED']);
    expect(decision.enabled).toBe(false);
  });

  it('shares one reason vocabulary with the database constraint', () => {
    // test/integration/automation-capability.test.ts asserts the database accepts exactly these
    // values; this list is the application's half of that contract.
    expect([...AUTOMATION_BLOCKED_REASONS]).toEqual([
      'licence_required',
      'plan_limit',
      'infra_blocked',
      'not_configured',
    ]);
  });
});
