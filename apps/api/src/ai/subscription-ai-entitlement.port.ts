import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '../config/config.module';
import { EntitlementResolver } from '../entitlements/entitlement.resolver';
import {
  AiEntitlementPort,
  type AiEntitlementCheck,
  type AiEntitlementDecision,
} from './ai-entitlement.port';

/**
 * Phase 8 implementation of the seam. With enforcement off it is the Phase 7 port, unchanged. With
 * enforcement on it asks the resolver about `ai.enabled` and carries the plan's model allow-list and
 * RPM cap back to the policy resolver.
 */
@Injectable()
export class SubscriptionAiEntitlementPort extends AiEntitlementPort {
  constructor(
    @Inject(EntitlementResolver) private readonly resolver: EntitlementResolver,
    @Inject(ConfigService) private readonly config: ConfigService,
  ) {
    super();
  }

  override async check(input: AiEntitlementCheck): Promise<AiEntitlementDecision> {
    if (this.config.config.billing.enforcement !== 'on') {
      return super.check(input);
    }
    const plan = await this.resolver.resolveAi(input.tenantId);
    if (!plan.decision.allowed) {
      return { allowed: false, reason: 'not_entitled' };
    }
    return {
      allowed: true,
      reason: 'plan_included',
      ...(plan.allowedModels === null ? {} : { allowedModels: plan.allowedModels }),
      ...(plan.rpmLimit === null ? {} : { rpmLimit: plan.rpmLimit }),
    };
  }
}
