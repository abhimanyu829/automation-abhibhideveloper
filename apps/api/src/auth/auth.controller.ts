import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import {
  acceptedResponseSchema,
  emailVerificationConfirmSchema,
  emailVerificationRequestSchema,
  emailVerifiedResponseSchema,
  loginRequestSchema,
  mfaConfirmRequestSchema,
  mfaDisableRequestSchema,
  mfaEnrollmentResponseSchema,
  mfaRecoveryCodesRegenerateRequestSchema,
  mfaRecoveryCodesResponseSchema,
  mfaVerifyRequestSchema,
  passwordChangeRequestSchema,
  passwordForgotRequestSchema,
  passwordResetRequestSchema,
  registerRequestSchema,
  registrationAcceptedResponseSchema,
  sessionListResponseSchema,
  type AcceptedResponse,
  type CurrentUserResponse,
  type EmailVerifiedResponse,
  type LoginRequest,
  type LoginResponse,
  type MfaEnrollmentResponse,
  type RegisterRequest,
  type RegistrationAcceptedResponse,
  type SessionListResponse,
} from '@saas/contracts';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/parse-env';
import { ZodValidationPipe } from '../common/pipes/zod-validation.pipe';
import { AuthService, type AuthRequestContext, type IssuedSessionCookies } from './auth.service';
import { sessionNotFound } from './auth-errors';
import { AuthGuard, AllowPrimaryAuth, RequireAuthLevel } from './auth.guard';
import {
  serializeClearedCookie,
  serializeCsrfCookie,
  serializeSessionCookie,
  readSessionSecret,
} from './cookies';
import { CsrfGuard, SkipCsrf } from './csrf';
import {
  CurrentAuth,
  readClientIp,
  readCookieHeader,
  readUserAgent,
  type AuthContext,
} from './request-context';

/**
 * The authentication HTTP surface.
 *
 * Three rules shape every handler here:
 *
 *  1. **The session secret never appears in a body.** It leaves the process only inside a
 *     `Set-Cookie` header built by `cookies.ts`, so no client can put it in `localStorage` and
 *     no log or error envelope can contain it.
 *  2. **Bodies are validated by the shared contracts with a strict allowlist.** Every request
 *     schema is `.strict()`, so a body carrying `role`, `tenant_id`, `status` or any other
 *     field this API does not accept is rejected rather than silently ignored — the classic
 *     mass-assignment upgrade path.
 *  3. **Guard order.** `AuthGuard` runs before `CsrfGuard` (see `auth.guard.ts`); public
 *     state-changing routes keep the origin check through `CsrfGuard` and skip only the token
 *     comparison with `@SkipCsrf()`.
 *
 * Responses that must not reveal whether an account exists (`register`, verification resend,
 * forgot password) return a fixed body, and every one of them is 2xx regardless of the
 * account's state.
 */
@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Post('register')
  @SkipCsrf()
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Register an account',
    description:
      'Creates a pending-verification account and sends a verification link. The answer is identical whether or not the address was already registered, so registration cannot be used to discover accounts. Responds 503 MAIL_UNAVAILABLE when the message could not be delivered — never a false success.',
  })
  @ApiResponse({ status: 202, description: 'Registration accepted (generic for every input)' })
  async register(
    @Body(new ZodValidationPipe(registerRequestSchema)) body: RegisterRequest,
    @Req() request: Request,
  ): Promise<RegistrationAcceptedResponse> {
    await this.auth.register(
      {
        email: body.email,
        password: body.password,
        displayName: body.displayName,
      },
      this.requestContext(request),
    );
    // No session is minted and no existing cookie is touched: the account cannot sign in
    // until the address is confirmed, and clearing cookies here would silently sign out a
    // user who happens to register a second account in the same browser.
    return registrationAcceptedResponseSchema.parse({ status: 'pending_verification' });
  }

  @Post('login')
  @SkipCsrf()
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Sign in with a password',
    description:
      'Returns `mfa_required` with a short-lived challenge session when the account has a second factor, and `authenticated` with a fresh session otherwise. The session secret is set as an HttpOnly cookie only.',
  })
  @ApiResponse({ status: 200, description: 'Signed in, or a second factor is required' })
  @ApiResponse({ status: 401, description: 'INVALID_CREDENTIALS — identical for every failure' })
  @ApiResponse({ status: 403, description: 'EMAIL_UNVERIFIED or ACCOUNT_SUSPENDED' })
  @ApiResponse({ status: 429, description: 'RATE_LIMITED' })
  async login(
    @Body(new ZodValidationPipe(loginRequestSchema)) body: LoginRequest,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginResponse> {
    const result = await this.auth.login(
      { email: body.email, password: body.password },
      this.requestContext(request),
    );
    // Always a fresh session: either a fully authenticated one, or a short-lived
    // `primary` challenge session that only the MFA routes accept.
    this.issueCookies(response, result.cookies);
    return result.response;
  }

  @Post('logout')
  @AllowPrimaryAuth()
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Sign out of the current session' })
  async logout(
    @CurrentAuth() auth: AuthContext,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logout(auth);
    this.clearCookies(response);
  }

  @Post('logout-all')
  @RequireAuthLevel('mfa')
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Sign out of every session of this account',
    description: 'Revokes every live session including the caller’s own.',
  })
  async logoutAll(
    @CurrentAuth() auth: AuthContext,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logoutAll(auth);
    this.clearCookies(response);
  }

  @Get('me')
  @UseGuards(AuthGuard)
  @ApiOperation({ summary: 'The authenticated caller' })
  async me(@CurrentAuth() auth: AuthContext): Promise<CurrentUserResponse> {
    return await this.auth.describeCurrentUser(auth);
  }

  @Get('sessions')
  @UseGuards(AuthGuard)
  @ApiOperation({
    summary: 'List this account’s live sessions',
    description: 'Metadata only: never a token hash, a CSRF hash or a session secret.',
  })
  async sessions(@CurrentAuth() auth: AuthContext): Promise<SessionListResponse> {
    const sessions = await this.auth.listSessions(auth);
    return sessionListResponseSchema.parse({ sessions });
  }

  @Delete('sessions/:sessionId')
  @RequireAuthLevel('mfa')
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Revoke one of this account’s sessions',
    description:
      'A session id belonging to another account matches no row and is reported as absent, so ids cannot be probed.',
  })
  async revokeSession(
    @CurrentAuth() auth: AuthContext,
    @Param('sessionId') sessionId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    // Validated by hand rather than with a schema: the parameter is a single identifier, and
    // anything that is not shaped like one cannot name a session this account owns.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(sessionId)) {
      throw sessionNotFound();
    }
    await this.auth.revokeSession(auth, sessionId);
    if (sessionId === auth.sessionId) {
      // Revoking the current session also drops its cookies; leaving them would present a
      // secret the server has already discarded.
      this.clearCookies(response);
    }
  }

  @Post('email/verification/request')
  @SkipCsrf()
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Send (or resend) an email verification link',
    description: 'Generic answer for every input. A new link supersedes the previous one.',
  })
  async requestEmailVerification(
    @Body(new ZodValidationPipe(emailVerificationRequestSchema)) body: { email: string },
    @Req() request: Request,
  ): Promise<AcceptedResponse> {
    await this.auth.requestEmailVerification(body.email, this.requestContext(request));
    return acceptedResponseSchema.parse({ status: 'accepted' });
  }

  @Post('email/verification/confirm')
  @SkipCsrf()
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Consume an email verification link',
    description: 'Single use: a replayed or expired link is rejected.',
  })
  async confirmEmailVerification(
    @Body(new ZodValidationPipe(emailVerificationConfirmSchema)) body: { token: string },
  ): Promise<EmailVerifiedResponse> {
    await this.auth.confirmEmailVerification(body.token);
    return emailVerifiedResponseSchema.parse({ status: 'verified' });
  }

  @Post('password/forgot')
  @SkipCsrf()
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Start a password reset',
    description:
      'Always the same answer: an unknown address gets no mail and no different response.',
  })
  async forgotPassword(
    @Body(new ZodValidationPipe(passwordForgotRequestSchema)) body: { email: string },
    @Req() request: Request,
  ): Promise<AcceptedResponse> {
    await this.auth.forgotPassword(body.email, this.requestContext(request));
    return acceptedResponseSchema.parse({ status: 'accepted' });
  }

  @Post('password/reset')
  @SkipCsrf()
  @UseGuards(CsrfGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Complete a password reset',
    description:
      'Consumes the token, stores the new hash, invalidates every other reset token and revokes every session of the account.',
  })
  async resetPassword(
    @Body(new ZodValidationPipe(passwordResetRequestSchema))
    body: {
      token: string;
      password: string;
    },
    @Req() request: Request,
  ): Promise<void> {
    await this.auth.resetPassword(body.token, body.password, this.requestContext(request));
  }

  @Post('password/change')
  @RequireAuthLevel('mfa')
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Change the password of the signed-in account',
    description:
      'Requires the current password, revokes every other session and rotates the caller’s own session cookie.',
  })
  async changePassword(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(passwordChangeRequestSchema))
    body: {
      currentPassword: string;
      newPassword: string;
    },
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const cookies = await this.auth.changePassword(
      auth,
      { currentPassword: body.currentPassword, newPassword: body.newPassword },
      this.requestContext(request),
    );
    this.issueCookies(response, cookies);
  }

  @Post('mfa/enrollment')
  @RequireAuthLevel('mfa')
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Begin TOTP enrolment',
    description:
      'Returns the otpauth URI and the manual entry key once. The enrolment is not active until a valid code is confirmed; the seed is stored sealed.',
  })
  async beginMfaEnrollment(@CurrentAuth() auth: AuthContext): Promise<MfaEnrollmentResponse> {
    return mfaEnrollmentResponseSchema.parse(await this.auth.beginMfaEnrollment(auth));
  }

  @Post('mfa/enrollment/confirm')
  @RequireAuthLevel('mfa')
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Confirm TOTP enrolment with a code',
    description: 'Activates the second factor and issues recovery codes exactly once.',
  })
  async confirmMfaEnrollment(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(mfaConfirmRequestSchema)) body: { code: string },
    @Req() request: Request,
  ): Promise<{ recoveryCodes: readonly string[] }> {
    const result = await this.auth.confirmMfaEnrollment(
      auth,
      body.code,
      this.requestContext(request),
    );
    return mfaRecoveryCodesResponseSchema.parse({ recoveryCodes: [...result.recoveryCodes] });
  }

  @Post('mfa/verify')
  @AllowPrimaryAuth()
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Satisfy the second-factor challenge',
    description:
      'Accepts a TOTP code or a single-use recovery code, then rotates the session secret and upgrades it to a fully authenticated session.',
  })
  async verifyMfaChallenge(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(mfaVerifyRequestSchema)) body: { code: string },
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginResponse> {
    const result = await this.auth.verifyMfaChallenge(
      auth,
      body.code,
      this.requestContext(request),
    );
    this.issueCookies(response, result.cookies);
    return result.response;
  }

  @Post('mfa/disable')
  @RequireAuthLevel('mfa')
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Disable the second factor',
    description: 'Requires a step-up proof (the current password or a valid TOTP code).',
  })
  async disableMfa(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(mfaDisableRequestSchema))
    body: {
      password?: string | undefined;
      code?: string | undefined;
    },
    @Req() request: Request,
  ): Promise<void> {
    await this.auth.disableMfa(
      auth,
      { password: body.password, code: body.code },
      this.requestContext(request),
    );
  }

  @Post('mfa/recovery-codes/regenerate')
  @RequireAuthLevel('mfa')
  @UseGuards(AuthGuard, CsrfGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Replace the recovery codes',
    description:
      'Requires a step-up proof. Every previous code stops working the moment the new set is issued.',
  })
  async regenerateRecoveryCodes(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(mfaRecoveryCodesRegenerateRequestSchema))
    body: {
      password?: string | undefined;
      code?: string | undefined;
    },
    @Req() request: Request,
  ): Promise<{ recoveryCodes: readonly string[] }> {
    const result = await this.auth.regenerateRecoveryCodes(
      auth,
      { password: body.password, code: body.code },
      this.requestContext(request),
    );
    return mfaRecoveryCodesResponseSchema.parse({ recoveryCodes: [...result.recoveryCodes] });
  }

  /** Collects the per-request facts the flows need. */
  private requestContext(request: Request): AuthRequestContext {
    return {
      ip: readClientIp(request),
      userAgent: readUserAgent(request),
      presentedSessionSecret: readSessionSecret(
        readCookieHeader(request),
        this.config.auth.sessionCookieName,
      ),
    };
  }

  /** Writes the session cookie pair. The secret exists only in these headers. */
  private issueCookies(response: Response, cookies: IssuedSessionCookies): void {
    response.append('Set-Cookie', serializeSessionCookie(this.config, cookies.secret));
    response.append('Set-Cookie', serializeCsrfCookie(this.config, cookies.csrfSecret));
  }

  /** Removes both cookies, matching the attributes they were set with. */
  private clearCookies(response: Response): void {
    response.append(
      'Set-Cookie',
      serializeClearedCookie(this.config, this.config.auth.sessionCookieName),
    );
    response.append(
      'Set-Cookie',
      serializeClearedCookie(this.config, this.config.auth.csrfCookieName),
    );
  }
}
