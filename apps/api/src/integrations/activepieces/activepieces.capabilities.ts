import type { ActivepiecesConfig } from './activepieces.config';

/**
 * The capability registry: the single source of truth for "what may this build do right now".
 *
 * Every entry answers three questions at once, because a caller needs all three: is the code
 * present, is it configured, and is it licensed/permitted. Collapsing them is how a demo ends up
 * showing a live-looking button over a capability that cannot work — the failure mode §4.2 and §10.4
 * of the brief exist to prevent.
 *
 * The registry is computed, never stored: it is a pure function of configuration, the licence
 * decision, and the Phase 3 dependency. A restart therefore cannot leave a stale "enabled" behind
 * (§P5-013).
 */

export const CAPABILITY_STATES = [
  /** Built, configured, and callable against the instance as it stands. */
  'AVAILABLE',
  /** Built, but the licence/entitlement that permits its use is absent. */
  'LICENSE_GATED',
  /** Built, but a control from an earlier phase (public ingress/TLS) is not in place. */
  'INFRA_BLOCKED',
  /** Built, but the operator has not configured it. */
  'NOT_CONFIGURED',
  /** Not built in this phase. */
  'NOT_IMPLEMENTED',
] as const;

export type CapabilityState = (typeof CAPABILITY_STATES)[number];

export const CAPABILITY_IDS = [
  'instance_health',
  'instance_flags',
  'embed_session',
  'embedded_builder',
  'flows_list',
  'flow_metadata',
  'flow_authoring',
  'run_history',
  'connections',
  'project_provisioning',
  'activation',
  'webhook_triggers',
  'scheduled_triggers',
  'production_execution',
] as const;

export type CapabilityId = (typeof CAPABILITY_IDS)[number];

export interface CapabilityEntry {
  readonly id: CapabilityId;
  /** Stable machine reason, so a client can branch without parsing prose. */
  readonly reason: string | null;
  readonly state: CapabilityState;
  /** Operator-facing explanation. Never claims more than the state does. */
  readonly detail: string;
}

export interface CapabilityInput {
  readonly config: ActivepiecesConfig;
  /**
   * The owner's written confirmation that use of the enterprise surface is licensed. Injected
   * rather than read from the environment here, so the decision has one owner (the Phase 5 Stage 1
   * gate) and this module cannot disagree with it.
   */
  readonly licenceConfirmed: boolean;
}

/**
 * Builds the registry.
 *
 * Order matters: licence first, then infrastructure, then configuration, then implementation. The
 * first obstacle is the one reported, so an operator is not told "not configured" about something
 * that is in fact unlicensed.
 */
export function buildCapabilityRegistry(input: CapabilityInput): readonly CapabilityEntry[] {
  const { config, licenceConfirmed } = input;

  // The reason is the capability's blocker, not the gate's configuration state: a licence-gated
  // capability is gated because the entitlement is absent, and saying "not configured" here would
  // send an operator to the wrong file.
  const unlicensed = (id: CapabilityId, detail: string): CapabilityEntry => ({
    id,
    reason: 'licence_required',
    state: 'LICENSE_GATED',
    detail,
  });
  const ingressBlocked = (id: CapabilityId, detail: string): CapabilityEntry => ({
    id,
    reason: 'infra_blocked',
    state: 'INFRA_BLOCKED',
    detail,
  });
  const available = (id: CapabilityId, detail: string): CapabilityEntry => ({
    id,
    reason: null,
    state: 'AVAILABLE',
    detail,
  });
  const notImplemented = (id: CapabilityId, detail: string): CapabilityEntry => ({
    id,
    reason: 'not_implemented',
    state: 'NOT_IMPLEMENTED',
    detail,
  });
  const notConfigured = (id: CapabilityId, detail: string): CapabilityEntry => ({
    id,
    reason: 'not_configured',
    state: 'NOT_CONFIGURED',
    detail,
  });

  const instanceReachable = config.baseUrl !== null;

  return [
    instanceReachable
      ? available('instance_health', 'Health probing is built and configured.')
      : notConfigured(
          'instance_health',
          'ACTIVEPIECES_BASE_URL is not set, so nothing can be probed.',
        ),

    instanceReachable
      ? available(
          'instance_flags',
          'Flag reading is built and configured; it reveals edition and limits.',
        )
      : notConfigured('instance_flags', 'ACTIVEPIECES_BASE_URL is not set.'),

    // Embedding. Built behind the Stage 1 gate; the entitlement is the Activepieces enterprise plan,
    // which no key on this installation provides.
    licenceConfirmed && config.embedEnabled
      ? available('embed_session', 'Embed sessions may be minted; the signing key is configured.')
      : !licenceConfirmed
        ? unlicensed(
            'embed_session',
            'Embedding is an Activepieces enterprise capability and no licence is confirmed for this installation.',
          )
        : notConfigured(
            'embed_session',
            'ACTIVEPIECES_EMBED_ENABLED is false, or its signing key reference is missing.',
          ),

    licenceConfirmed && config.embedEnabled && config.publicEmbedUrl !== null
      ? available(
          'embedded_builder',
          'The builder may be embedded from the configured public origin.',
        )
      : !licenceConfirmed
        ? unlicensed(
            'embedded_builder',
            'The embedded builder is an Activepieces enterprise capability and no licence is confirmed.',
          )
        : notConfigured(
            'embedded_builder',
            'Embedding is enabled but ACTIVEPIECES_PUBLIC_EMBED_URL is missing, so there is no origin to frame.',
          ),

    // Project and flow operations need the platform API, which needs the licence and an API key.
    !licenceConfirmed
      ? unlicensed(
          'flows_list',
          'Listing flows in other projects requires the Activepieces platform API, which this edition does not license.',
        )
      : config.projectApiEnabled
        ? available('flows_list', 'Flow listing is configured against the platform API.')
        : notConfigured('flows_list', 'ACTIVEPIECES_PROJECT_API_ENABLED is false.'),

    !licenceConfirmed
      ? unlicensed(
          'flow_metadata',
          'Flow metadata reads require the platform API, which is not licensed.',
        )
      : notImplemented('flow_metadata', 'Stage 5.6 has not implemented metadata reads yet.'),

    !licenceConfirmed
      ? unlicensed(
          'flow_authoring',
          'Flow authoring requires the embedded builder and its entitlement.',
        )
      : notImplemented('flow_authoring', 'Stage 5.6 has not implemented authoring operations yet.'),

    !licenceConfirmed
      ? unlicensed('run_history', 'Run history requires the platform API, which is not licensed.')
      : notImplemented('run_history', 'Stage 5.6 has not implemented run history yet.'),

    !licenceConfirmed
      ? unlicensed(
          'connections',
          'Connection metadata requires the platform API, which is not licensed.',
        )
      : notImplemented('connections', 'Stage 5.7 has not implemented connection handling yet.'),

    // Provisioning. Even a licence would not help on this plan: the free plan rejected a second
    // project with 402 FEATURE_DISABLED during Phase 2.
    licenceConfirmed
      ? notImplemented(
          'project_provisioning',
          'Licensed, but no provisioning adapter exists yet; the plan rejected a second project in Phase 2.',
        )
      : unlicensed(
          'project_provisioning',
          'Creating Activepieces projects needs a licence; on this plan a second project is refused with 402 FEATURE_DISABLED.',
        ),

    // Activation family: Phase 3 Gate E is the blocker, not the licence.
    config.phase3IngressReady && config.workflowActivationEnabled
      ? available('activation', 'Activation is configured and the public ingress is verified.')
      : ingressBlocked(
          'activation',
          'Activation stays closed until Phase 3 Gate E (public HTTPS origin, TLS) is accepted.',
        ),

    config.phase3IngressReady && config.webhookTriggersEnabled
      ? available('webhook_triggers', 'Webhook triggers are configured and ingress is verified.')
      : ingressBlocked(
          'webhook_triggers',
          'Webhook triggers need a verified public ingress; Phase 3 Gate E is blocked.',
        ),

    config.phase3IngressReady && config.scheduledTriggersEnabled
      ? available(
          'scheduled_triggers',
          'Scheduled triggers are configured and ingress is verified.',
        )
      : ingressBlocked(
          'scheduled_triggers',
          'Scheduled triggers were never verified end to end; Phase 3 Gate E is blocked.',
        ),

    ingressBlocked(
      'production_execution',
      'Customer-facing production execution depends on the same Phase 3 ingress/scheduling acceptance.',
    ),
  ];
}

/** Convenience for a diagnostic endpoint: the registry as a stable map. */
export function capabilityMap(
  registry: readonly CapabilityEntry[],
): Readonly<Record<CapabilityId, CapabilityEntry>> {
  const map = {} as Record<CapabilityId, CapabilityEntry>;
  for (const entry of registry) map[entry.id] = entry;
  return map;
}

/**
 * The single check every call site must use before touching the vendor.
 *
 * Returns the error code to refuse with, or `null` when the capability is available. Written as a
 * lookup rather than as scattered `if` statements so a new capability cannot be added without
 * deciding what happens when it is unavailable.
 */
export function refusalFor(entry: CapabilityEntry | undefined): string | null {
  if (entry === undefined) return 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE';
  if (entry.state === 'AVAILABLE') return null;
  if (entry.state === 'LICENSE_GATED') return 'ACTIVEPIECES_FEATURE_NOT_LICENSED';
  if (entry.state === 'INFRA_BLOCKED') return 'PHASE3_INGRESS_NOT_READY';
  return 'ACTIVEPIECES_CAPABILITY_UNAVAILABLE';
}
