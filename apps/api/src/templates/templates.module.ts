import { Module, type DynamicModule } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { StorageModule } from '../storage/storage.module';
import type { ActivepiecesResolvedConfig } from '../integrations/activepieces/activepieces.module';
import {
  ACTIVEPIECES_CONFIG,
  ACTIVEPIECES_LICENCE_CONFIRMED,
} from '../integrations/activepieces/activepieces.tokens';
import {
  ActivepiecesCapabilitySource,
  TEMPLATE_CAPABILITY_SOURCE,
} from './template-capability-source';
import { TemplateAdminController } from './template-admin.controller';
import { TemplateDeploymentService } from './template-deployment.service';
import { TemplateMarketplaceController } from './template-marketplace.controller';
import { TemplateService } from './template.service';
import { TemplateStorageService } from './template-storage.service';

/**
 * The template marketplace module.
 *
 * Two wiring decisions worth recording:
 *
 *  - The module is dynamic and receives the **already-resolved** Activepieces configuration. It does
 *    not import `ActivepiecesModule`, because registering that module again would mount its
 *    controllers a second time; and it does not read the environment itself, because configuration is
 *    parsed once at bootstrap (`PlatformConfigModule`). The values it receives here are the same
 *    objects the Phase 5 boundary uses, so the deployment preflight cannot disagree with it.
 *  - The package upload's raw body parser is installed in `bootstrap.ts`, immediately before the
 *    application JSON parser, rather than as Nest middleware. Middleware path matching interacts with
 *    the global prefix, and the upload route must be unambiguous: one prefix, one parser, one limit.
 */
@Module({})
export class TemplatesModule {
  static register(activepieces: ActivepiecesResolvedConfig): DynamicModule {
    return {
      module: TemplatesModule,
      // Auth is imported for `RateLimitService` (the upload and publish routes are rate limited) and
      // for the guards' collaborators. Audit is named explicitly rather than relied on as ambient:
      // every module that writes security records should show that dependency in the graph.
      imports: [StorageModule, AuditModule, AuthModule, AuthorizationModule],
      controllers: [TemplateAdminController, TemplateMarketplaceController],
      providers: [
        { provide: ACTIVEPIECES_CONFIG, useValue: activepieces.config },
        { provide: ACTIVEPIECES_LICENCE_CONFIRMED, useValue: activepieces.licenceConfirmed },
        TemplateService,
        TemplateStorageService,
        TemplateDeploymentService,
        ActivepiecesCapabilitySource,
        {
          // The preflight reads the Phase 5 registry through this token, so a test can substitute a
          // source and prove the answer is computed rather than remembered (TPL-30).
          provide: TEMPLATE_CAPABILITY_SOURCE,
          useExisting: ActivepiecesCapabilitySource,
        },
      ],
      exports: [TemplateService, TemplateDeploymentService],
    };
  }
}
