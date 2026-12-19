import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import { EntitlementsModule } from '../entitlements/entitlements.module';
import { TenancyController } from './tenancy.controller';
import { TenantService } from './tenant.service';
import { WorkspaceController } from './workspace.controller';
import { WorkspaceService } from './workspace.service';

/**
 * Tenant and workspace wiring.
 *
 * Only the modules that are *not* global are imported: `DatabaseModule`, `LoggingModule` and
 * `PlatformConfigModule` register themselves `@Global()`, so naming them here would suggest a
 * dependency that is not actually declared. The three that are named are real dependencies:
 *
 *  - `AuditModule` — every state change writes its record inside the same transaction; audit is
 *    deliberately not global, so a module that writes security history says so.
 *  - `AuthModule` — `AuthGuard` and `CsrfGuard` guard every route here.
 *  - `AuthorizationModule` — `TenantGuard` and `PermissionGuard` resolve the tenant/workspace
 *    context and decide the permission.
 *
 * `app.module.ts` is not edited by this change: the root module owns wiring, and a slice that
 * also registered itself there would conflict with whoever lands it. Mounting this module is a
 * single import.
 */
@Module({
  imports: [AuditModule, AuthModule, AuthorizationModule, EntitlementsModule],
  controllers: [TenancyController, WorkspaceController],
  providers: [TenantService, WorkspaceService],
  exports: [TenantService, WorkspaceService],
})
export class TenancyModule {}
