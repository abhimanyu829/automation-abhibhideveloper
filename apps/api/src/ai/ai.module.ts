import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { DatabaseModule } from '../database/database.module';
import { QuotaModule } from '../usage/quota.module';
import { AiAdminController } from './ai-admin.controller';
import { AiConfigService } from './ai-config.service';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { AiEntitlementPort } from './ai-entitlement.port';
import { SubscriptionAiEntitlementPort } from './subscription-ai-entitlement.port';
import { AiGatewayClient } from './ai-gateway.client';
import { AiAccessKeyService } from './ai-keys.service';
import { AiPolicyResolver } from './ai-policy.service';
import { AiPrincipalGuard } from './ai-principal.guard';
import { AiRuntimeController } from './ai-runtime.controller';
import { AiRuntimeService } from './ai-runtime.service';
import { AiUsageService } from './ai-usage.service';

/**
 * Phase 7: the AI control plane and the gateway client.
 *
 * No `forRoot`/`register`: unlike the templates module there is no upstream edition to detect, because the
 * gateway is reached over HTTP and its availability is a runtime question (`gateway.configured`), not a
 * boot-time one. A deployment without a gateway starts normally and answers
 * `AI_GATEWAY_UNAVAILABLE / gateway_not_configured` — which is a truer state than refusing to boot.
 *
 * `AuthModule` is imported for `AuthGuard` (the session half of `AiPrincipalGuard`), `RateLimitService`
 * (the per-workspace request budget), and `CsrfGuard`; `AuthorizationModule` for the staff guards.
 */
@Module({
  imports: [
    DatabaseModule,
    AuditModule,
    AuthModule,
    AuthorizationModule,
    EntitlementsModule,
    QuotaModule,
  ],
  controllers: [AiAdminController, AiRuntimeController],
  providers: [
    AiConfigService,
    AiAccessKeyService,
    AiPolicyResolver,
    AiUsageService,
    AiGatewayClient,
    AiRuntimeService,
    AiPrincipalGuard,
    { provide: AiEntitlementPort, useClass: SubscriptionAiEntitlementPort },
  ],
  exports: [AiGatewayClient, AiPolicyResolver, AiUsageService],
})
export class AiModule {}
