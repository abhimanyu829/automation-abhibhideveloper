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

/**
 * Root module of the SaaS API.
 *
 * Phase 1 wiring only: configuration, logging, the three infrastructure clients,
 * observability seams, and health endpoints.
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
  ): DynamicModule {
    return {
      module: AppModule,
      imports: [
        PlatformConfigModule.forRoot(config),
        LoggingModule.forRoot(logger),
        ObservabilityModule.forRoot(observability),
        DatabaseModule,
        AuditModule,
        MailModule,
        CacheModule,
        StorageModule,
        AuthModule,
        AuthorizationModule,
        HealthModule,
      ],
    };
  }
}
