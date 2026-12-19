import { Injectable } from '@nestjs/common';

/**
 * The Phase 8 seam, deliberately narrow.
 *
 * Subscription entitlements do not exist yet, so this port cannot refuse anything — and it says so in
 * its return value rather than pretending to be a check. Phase 8 replaces the provider with one that
 * reads entitlements; nothing else in the AI control plane changes.
 *
 * It is a real interface with a real call site (the policy resolver invokes it before every provider
 * request), which is what makes the seam provable: a test substitutes a denying provider and observes
 * the refusal.
 */

export type AiCapability = 'ai.chat';

export type AiEntitlementReason = 'plan_included' | 'not_entitled' | 'no_policy';

export interface AiEntitlementDecision {
  readonly allowed: boolean;
  readonly reason: AiEntitlementReason;
  /** Plan model allow-list. Absent means the plan sets no restriction. */
  readonly allowedModels?: readonly string[];
  /** Plan requests-per-minute cap. Absent means the plan sets none. */
  readonly rpmLimit?: number;
}

/** The token the runtime and the policy resolver inject. */
export const AI_ENTITLEMENT_PORT = Symbol('AI_ENTITLEMENT_PORT');

export interface AiEntitlementCheck {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly capability: AiCapability;
}

@Injectable()
export class AiEntitlementPort {
  /**
   * Phase 7 default: every workspace that has a policy is entitled, because the policy *is* the
   * entitlement until billing exists. The reason says exactly that, so a caller that inspects it is
   * not misled into thinking a plan was checked.
   */
  check(_input: AiEntitlementCheck): Promise<AiEntitlementDecision> {
    return Promise.resolve({ allowed: true, reason: 'no_policy' });
  }
}
