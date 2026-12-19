/**
 * The server-side capability gate for automation provisioning (Phase 5 Stage 1).
 *
 * Phase 5's Stage 0 preflight found every provisioning path unavailable: edition `ee` with no
 * licence key, a free plan that answers `402 FEATURE_DISABLED` for a second project, cross-project
 * API keys gated behind a paid Platform capability, and no public ingress to schedule against.
 * The owner's instruction is that a capability in that position is *gated server-side*, and that a
 * disabled integration is never presented as a working feature.
 *
 * This module is that gate. It is deliberately boring: a pure decision function over two inputs,
 * no I/O, no database, no Activepieces call. Everything about it is chosen so that the closed
 * direction is the default and the open direction cannot be reached by accident.
 *
 * Design rules, each of which exists because of a specific failure the brief forbids:
 *
 *  1. **Closed by default.** An unset, empty or unrecognised mode yields `disabled`. A typo
 *     cannot open the gate; it can only close it harder.
 *  2. **Two-key open.** `AP_INTEGRATION_MODE=enabled` alone is not enough: provisioning also
 *     requires `AP_INTEGRATION_LICENCE_CONFIRMED=true`, which is an assertion by the owner that
 *     written vendor confirmation exists. The gate cannot verify the licence — it can only refuse
 *     to run without the assertion, so a missing document reads as a closed gate rather than as an
 *     untested assumption.
 *  3. **Reasons are a closed vocabulary** shared with the database
 *     (`automation_bindings_blocked_reason_valid`), so what the API reports and what a binding
 *     records cannot drift apart.
 *  4. **A gate that can never open is not a gate.** `enabled` is reachable in principle — that is
 *     what makes the closed test meaningful — but only through config an operator must set
 *     deliberately, and never through a request.
 *
 * Stage 1 has no provisioning implementation, so even an open gate reports `enabled: true` with
 * `provisioningImplemented: false`. Wiring the adapter is a later stage; until then an open gate
 * still cannot provision, which keeps the two concerns (licensed? implemented?) separate.
 */

/** The closed vocabulary. Mirrors `automation_bindings_blocked_reason_valid` in migration 0007. */
export const AUTOMATION_BLOCKED_REASONS = [
  'licence_required',
  'plan_limit',
  'infra_blocked',
  'not_configured',
] as const;

export type AutomationBlockedReason = (typeof AUTOMATION_BLOCKED_REASONS)[number];

/** Modes an operator may set. Anything else is treated as `disabled` (see rule 1). */
export const AUTOMATION_INTEGRATION_MODES = ['disabled', 'read_only', 'enabled'] as const;

export type AutomationIntegrationMode = (typeof AUTOMATION_INTEGRATION_MODES)[number];

export interface AutomationCapabilityInput {
  /** Raw `AP_INTEGRATION_MODE`, as read from the environment. */
  readonly mode: string | undefined;
  /** Raw `AP_INTEGRATION_LICENCE_CONFIRMED`, as read from the environment. */
  readonly licenceConfirmed: string | undefined;
}

export interface AutomationCapabilityDecision {
  /** True only when provisioning may be attempted at all. */
  readonly enabled: boolean;
  /** The effective mode after parsing an unrecognised value. */
  readonly mode: AutomationIntegrationMode;
  /**
   * Why the capability is closed, in the shared vocabulary; `null` when it is open. This is the
   * value a binding stores and the value a refusal reports, so they cannot disagree.
   */
  readonly reason: AutomationBlockedReason | null;
  /**
   * Whether this build can provision once the gate is open. Stage 1 cannot: it ships the gate and
   * the binding contract, not the adapter.
   */
  readonly provisioningImplemented: boolean;
}

function parseMode(raw: string | undefined): AutomationIntegrationMode {
  const value = (raw ?? '').trim().toLowerCase();
  return (AUTOMATION_INTEGRATION_MODES as readonly string[]).includes(value)
    ? (value as AutomationIntegrationMode)
    : 'disabled';
}

function isAffirmative(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  return value === 'true' || value === '1' || value === 'yes';
}

/**
 * Decides whether automation provisioning is available in this process.
 *
 * Order matters: a disabled or unrecognised mode short-circuits before the licence question, so a
 * deployment that has not opted in never has to answer a licensing question at all.
 */
export function evaluateAutomationCapability(
  input: AutomationCapabilityInput,
): AutomationCapabilityDecision {
  const mode = parseMode(input.mode);

  if (mode === 'disabled') {
    return {
      enabled: false,
      mode,
      reason: 'not_configured',
      provisioningImplemented: false,
    };
  }

  if (!isAffirmative(input.licenceConfirmed)) {
    // The deployment opted in but cannot show written vendor confirmation. The gate refuses on
    // the licensing ground, not on a generic "disabled": an operator reading logs must see which
    // document is missing.
    return {
      enabled: false,
      mode,
      reason: 'licence_required',
      provisioningImplemented: false,
    };
  }

  if (mode === 'read_only') {
    // `read_only` permits a future adapter to read status; it is not a provisioning permission.
    // Reporting `enabled: true` here would be the one bug that makes this gate worthless, so the
    // mode is checked explicitly rather than implied by "not disabled".
    return { enabled: false, mode, reason: 'not_configured', provisioningImplemented: false };
  }

  // Both keys present and the mode permits writing. Stage 1 still cannot provision — the adapter does not exist yet — so the
  // decision separates "may" from "can".
  return {
    enabled: true,
    mode,
    reason: null,
    provisioningImplemented: false,
  };
}

/** Reads the two variables through an injected reader, so a test can supply its own. */
export function readAutomationCapability(
  read: (name: string) => string | undefined,
): AutomationCapabilityDecision {
  return evaluateAutomationCapability({
    mode: read('AP_INTEGRATION_MODE'),
    licenceConfirmed: read('AP_INTEGRATION_LICENCE_CONFIRMED'),
  });
}

/**
 * Thrown by anything that would provision an automation environment while the gate is closed.
 *
 * `FEATURE_DISABLED` is the same code Activepieces itself answers with, so a client cannot tell
 * (and does not need to tell) whether the ceiling is ours or the vendor's.
 */
export class AutomationCapabilityDisabledError extends Error {
  public readonly code = 'FEATURE_DISABLED' as const;

  constructor(
    public readonly detail: {
      readonly reason: AutomationBlockedReason;
      readonly mode: AutomationIntegrationMode;
    },
  ) {
    super(`Automation provisioning is disabled (${detail.reason})`);
    this.name = 'AutomationCapabilityDisabledError';
  }
}

/** The guard every provisioning path must call first. It has no bypass branch. */
export function assertAutomationProvisioningAllowed(decision: AutomationCapabilityDecision): void {
  if (!decision.enabled) {
    throw new AutomationCapabilityDisabledError({
      reason: decision.reason ?? 'not_configured',
      mode: decision.mode,
    });
  }
  if (!decision.provisioningImplemented) {
    throw new AutomationCapabilityDisabledError({
      reason: 'not_configured',
      mode: decision.mode,
    });
  }
}
