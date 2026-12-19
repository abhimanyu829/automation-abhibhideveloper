import { Module, type DynamicModule } from '@nestjs/common';
import type { Logger } from 'pino';
import type { AppConfig } from './config/parse-env';
import { PlatformConfigModule } from './config/config.module';
import { LoggingModule } from './common/logging/logging.module';
import { DatabaseModule } from './database/database.module';
import { CacheModule } from './cache/cache.module';
import { StorageModule } from './storage/storage.module';
import {
  ObservabilityModule,
  type ObservabilityService,
} from './observability/observability.module';
import { HealthModule } from './health/health.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { AuthorizationModule } from './authorization/authorization.module';
import { MailModule } from './mail/mail.module';
import {
  ActivepiecesModule,
  type ActivepiecesResolvedConfig,
} from './integrations/activepieces/activepieces.module';
import { TemplatesModule } from './templates/templates.module';
import { AiModule } from './ai/ai.module';
import { BillingModule } from './billing/billing.module';
import { TenancyModule } from './tenancy/tenancy.module';
import { InvitationsModule } from './invitations/invitations.module';
import { UsageModule } from './usage/usage.module';
import { AlertModule } from './observability/alert.module';

/**
 * Root module of the SaaS API.
 *
 * Phase 1 wiring: configuration, logging, the three infrastructure clients,
 * observability seams, and health endpoints.
 *
 * Phase 4 adds the tenant, workspace and invitation route trees. They are registered
 * here — not merely injected by tests through `bootstrap`'s `extraModules` seam — so
 * that a real server actually mounts them. Registering them only in tests left the
 * whole Phase 4 API unrouted in production while the suite stayed green.
 *
 * Future business modules (identity, tenants, workspaces, authorization,
 * Activepieces adapter, templates, AI control, billing, entitlements, usage,
 * notifications, admin, audit) plug in here as sibling imports. They are NOT
 * stubbed in Phase 1: an empty module would imply functionality that does not
 * exist.
 */
@Module({})
export class AppModule {
  static register(
    config: AppConfig,
    logger: Logger,
    observability: ObservabilityService,
    activepieces: ActivepiecesResolvedConfig,
  ): DynamicModule {
    return {
      module: AppModule,
      imports: [
        PlatformConfigModule.forRoot(config),
        LoggingModule.forRoot(logger),
        ObservabilityModule.forRoot(observability),
        AlertModule,
        DatabaseModule,
        AuditModule,
        MailModule,
        CacheModule,
        StorageModule,
        AuthModule,
        AuthorizationModule,
        TenancyModule,
        // The vendor configuration is parsed once, from the same env map bootstrap validated, and
        // injected as a value. The module never reads `process.env` itself: doing so would bypass
        // startup validation and let a test or a stray export silently change the gate.
        ActivepiecesModule.register(activepieces),
        InvitationsModule,
        // Phase 6: receives the same resolved Activepieces configuration the Phase 5 boundary uses, so
        // the marketplace's deployment preflight cannot disagree with the capability registry.
        TemplatesModule.register(activepieces),
        // Phase 7: the AI control plane and the client for the internal LLM gateway. Registered here so
        // the admin routes and the completion route are mounted by a real server, not only by tests.
        AiModule,
        // Phase 8: billing catalogue, checkout, subscriptions, webhooks and entitlements. Boots without
        // Razorpay variables; the provider reports not_configured until they are set.
        BillingModule,
        // Phase 10: usage summaries (customer and staff) and, later, the AI token quota.
        UsageModule,
        HealthModule,
      ],
    };
  }
}
