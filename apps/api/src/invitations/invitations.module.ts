import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { AuthorizationModule } from '../authorization/authorization.module';
import {
  InvitationAcceptanceController,
  TenantInvitationsController,
  WorkspaceInvitationsController,
} from './invitations.controller';
import { InvitationsService } from './invitations.service';

/**
 * Invitation wiring.
 *
 * Only the modules that are *not* global are imported. `DatabaseModule`, `LoggingModule`,
 * `PlatformConfigModule` and `MailModule` register themselves `@Global()`, so naming them here
 * would suggest a dependency that is not declared in the graph. The three named ones are real:
 *
 *  - `AuditModule` — every invitation transition writes its record inside the same transaction,
 *    and audit is deliberately not global, so a module that writes security history says so.
 *  - `AuthModule` — `AuthGuard` and `CsrfGuard` guard every route here, including acceptance.
 *  - `AuthorizationModule` — `TenantGuard` and `PermissionGuard` resolve the tenant/workspace
 *    context and decide the permission.
 *
 * `app.module.ts` is not edited by this slice: the root module owns wiring, and a slice that also
 * registered itself there would conflict with whoever lands it. Mounting this module — alongside
 * `TenancyModule`, which owns the tenant and workspace routes an invitation points into — is a
 * single import.
 *
 * No new permission was added for this feature. Creating and revoking an invitation take the
 * existing `*.members.invite` permission (revoking is the same authority as granting, which is
 * how member suspension already reads), listing takes `*.members.read`, and changing the offered
 * role takes `*.members.update_role`, because that is what it is. Adding a parallel
 * `*.members.invite.read`-style permission would create a second vocabulary for one decision.
 */
@Module({
  imports: [AuditModule, AuthModule, AuthorizationModule],
  controllers: [
    TenantInvitationsController,
    WorkspaceInvitationsController,
    InvitationAcceptanceController,
  ],
  providers: [InvitationsService],
  exports: [InvitationsService],
})
export class InvitationsModule {}
