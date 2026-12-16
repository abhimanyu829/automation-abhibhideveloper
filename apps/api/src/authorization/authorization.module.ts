import { Module, type CanActivate, type Type } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthorizationService } from './authorization.service';
import { PermissionGuard } from './guards/permission.guard';
import { TenantGuard } from './guards/tenant.guard';

/**
 * Authorization wiring.
 *
 * `DatabaseModule`, `LoggingModule` and `PlatformConfigModule` are global, so only
 * `AuditModule` has to be imported here: a denial is recorded, and the record is part of the
 * decision rather than an optional extra. Importing `AuditModule` twice in the graph is free
 * — Nest resolves a module class to a single instance.
 *
 * `app.module.ts` is deliberately not edited by this change; the root module owns wiring and
 * a second module registering providers there would fight the engineer who owns it.
 */
@Module({
  imports: [AuditModule],
  providers: [AuthorizationService, TenantGuard, PermissionGuard],
  exports: [AuthorizationService, TenantGuard, PermissionGuard],
})
export class AuthorizationModule {}

/**
 * The guard pair, in the order they must run.
 *
 * `TenantGuard` resolves the contexts; `PermissionGuard` decides against them. Nest executes
 * guards in the order they are listed, so a controller wires itself with
 * `@UseGuards(...AUTHORIZATION_GUARDS)` and cannot accidentally invert the pair — which would
 * turn every permission check into a `context_required` denial.
 */
export const AUTHORIZATION_GUARDS: readonly Type<CanActivate>[] = [TenantGuard, PermissionGuard];
