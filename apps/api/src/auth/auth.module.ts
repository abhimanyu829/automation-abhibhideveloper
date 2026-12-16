import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { CsrfGuard } from './csrf';
import { MfaSecretService } from './mfa-secret.service';
import { PasswordService } from './password.service';
import { RateLimitService } from './rate-limit.service';
import { SessionService } from './session.service';

/**
 * Authentication wiring.
 *
 * Only `AuditModule` is imported explicitly: configuration, logging, the database, the cache
 * and mail are registered `@Global()` by their own modules, so identity work can depend on
 * them without importing infrastructure. Audit is deliberately *not* global — every module
 * that writes a security record names that dependency in its own imports, which keeps the
 * audit trail visible in the module graph rather than ambient.
 *
 * Everything is exported because later modules legitimately need these pieces:
 * `SessionService` and `AuthGuard` for any authenticated route, `RateLimitService` for
 * invitation and other sensitive actions, `PasswordService` and `MfaSecretService` for
 * account security screens. Exporting them does not weaken anything — each is already the
 * single implementation of its concern.
 *
 * `app.module.ts` is wired by the Phase 4 lead; this module is self-contained so that wiring
 * is a single import.
 */
@Module({
  controllers: [AuthController],
  imports: [AuditModule],
  providers: [
    SessionService,
    AuthService,
    AuthGuard,
    CsrfGuard,
    PasswordService,
    MfaSecretService,
    RateLimitService,
  ],
  exports: [
    SessionService,
    AuthService,
    AuthGuard,
    CsrfGuard,
    PasswordService,
    MfaSecretService,
    RateLimitService,
  ],
})
export class AuthModule {}
