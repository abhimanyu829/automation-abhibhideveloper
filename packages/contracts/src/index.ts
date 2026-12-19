/**
 * Shared API contracts for the SaaS platform.
 *
 * These schemas are the single source of truth for request/response shapes that
 * cross the HTTP boundary. Both the NestJS API and the Next.js web app parse
 * payloads with them, so a drift in either side fails fast instead of silently
 * rendering an unexpected shape.
 *
 * Rules:
 *  - No secrets, no infrastructure hostnames, no credentials in any response schema.
 *  - No business/tenant logic here; this package must stay dependency-light.
 */

import { z } from 'zod';

/** Version prefix applied to every public API route. */
export const API_V1_PREFIX = '/api/v1' as const;

/** Header used to correlate a client request with server logs. */
export const REQUEST_ID_HEADER = 'x-request-id' as const;

/** Maximum accepted length of an inbound request id before it is replaced. */
export const REQUEST_ID_MAX_LENGTH = 128 as const;

/** Pattern an inbound request id must satisfy to be trusted for correlation. */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * Stable machine-readable error codes. Clients must branch on `code`, never on
 * the human-readable `message`, which may change wording at any time.
 */
export const API_ERROR_CODES = [
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'DEPENDENCY_UNAVAILABLE',
  'SERVICE_UNAVAILABLE',
  // Phase 4 — authentication and account state.
  'UNAUTHENTICATED',
  'INVALID_CREDENTIALS',
  'EMAIL_UNVERIFIED',
  'ACCOUNT_SUSPENDED',
  'SESSION_EXPIRED',
  'MFA_REQUIRED',
  'MFA_INVALID',
  // Phase 4 — authorization and tenancy.
  'FORBIDDEN',
  'MEMBERSHIP_REQUIRED',
  'INVITATION_INVALID',
  'CONFLICT',
  // Phase 4 — a dependency that must not be faked (mail delivery today).
  'MAIL_UNAVAILABLE',
  // Phase 4 — tenant and workspace lifecycle refusals a client must branch on.
  // `CONFLICT` would cover all three, but a client that has to explain *why* a change was
  // refused (the last owner, an archived workspace, a state that cannot move that way) cannot
  // do that from one code without reading `details[].message`, which is a refusal token and
  // not a stable public vocabulary.
  'LAST_OWNER_REQUIRED',
  'WORKSPACE_ARCHIVED',
  'INVALID_STATUS_TRANSITION',
  // Phase 4 — the automation binding contract (ADR-012 §6): a project reference cannot be set
  // before the Phase 5 adapter provisions one, so the attempt is a documented refusal.
  'AUTOMATION_BINDING_LOCKED',
  // Phase 5 — vendor capability refusals. Each code names a different owner: a licence purchase, an
  // operator configuration fix, a mismatched release, or an outage. Collapsing them into one generic
  // code would turn the customer-facing explanation into a guess.
  //
  // Deliberately absent: a `WORKSPACE_ACCESS_DENIED` alias of `FORBIDDEN`. Two codes for one refusal
  // is how clients end up branching on the wrong one.
  'ACTIVEPIECES_FEATURE_NOT_LICENSED',
  'ACTIVEPIECES_CAPABILITY_UNAVAILABLE',
  'ACTIVEPIECES_VERSION_INCOMPATIBLE',
  'ACTIVEPIECES_PROJECT_NOT_PROVISIONED',
  'ACTIVEPIECES_BINDING_MISMATCH',
  'ACTIVEPIECES_UNAVAILABLE',
  'ACTIVEPIECES_TIMEOUT',
  'ACTIVEPIECES_AUTH_FAILED',
  'ACTIVEPIECES_RATE_LIMITED',
  'ACTIVEPIECES_RESOURCE_NOT_FOUND',
  'ACTIVEPIECES_REQUEST_REJECTED',
  'WORKFLOW_ACTIVATION_BLOCKED',
  'PHASE3_INGRESS_NOT_READY',
  // Phase 6 — the template marketplace. Each code answers a different question: is the template
  // missing, is it merely unpublished, was the package rejected, or is deployment impossible in
  // this environment. A single "template error" would force a client to parse prose.
  //
  // Deliberately absent again: a `TEMPLATE_PERMISSION_DENIED` alias of `FORBIDDEN`. The Phase 5
  // note above applies unchanged — one refusal, one code.
  'TEMPLATE_NOT_FOUND',
  'TEMPLATE_NOT_PUBLISHED',
  'TEMPLATE_VERSION_NOT_FOUND',
  'TEMPLATE_PACKAGE_INVALID',
  'TEMPLATE_PACKAGE_TOO_LARGE',
  'TEMPLATE_VERSION_IMMUTABLE',
  'TEMPLATE_DEPLOYMENT_UNAVAILABLE',
  // Phase 7 — AI control plane. Each code answers a question a caller must branch on: which model,
  // whose policy, whose budget, whose gateway. Collapsing them into FORBIDDEN would make the UI
  // unable to say anything true.
  'AI_PROVIDER_NOT_FOUND',
  'AI_MODEL_NOT_FOUND',
  'AI_MODEL_NOT_ALLOWED',
  'AI_ACCESS_DISABLED',
  'AI_BUDGET_EXHAUSTED',
  'AI_GATEWAY_UNAVAILABLE',
  'AI_GATEWAY_REJECTED',
  'AI_KEY_INVALID',
  'AI_PRICE_UNKNOWN',
  // Billing provider failures. Not configured is an operator fact; unavailable covers every other
  // provider-side failure without revealing which.
  'BILLING_NOT_CONFIGURED',
  'BILLING_PROVIDER_UNAVAILABLE',
  // Plan catalogue. A published version cannot be edited (the client should create a new draft), and
  // a plan or version that does not exist is distinct from the generic NOT_FOUND so the staff UI can
  // say which one.
  'PLAN_VERSION_IMMUTABLE',
  'PLAN_NOT_FOUND',
  // Checkout. The price is not on sale (draft, superseded, archived or unknown), or the tenant already
  // holds a live subscription. Both are conflicts the client resolves differently.
  'PRICE_NOT_PURCHASABLE',
  'SUBSCRIPTION_EXISTS',
  // Entitlement refusal. The denial code (EntitlementDecisionCode) travels in `reason` and `details`.
  'ENTITLEMENT_DENIED',
  // Usage metering and quota. A refused AI call because the period token limit would be exceeded, and a
  // quota store failure while a limit is defined.
  'QUOTA_EXCEEDED',
  'QUOTA_UNAVAILABLE',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const apiErrorDetailSchema = z.object({
  /** Location of the problem, e.g. `email` or `dependencies.0`. */
  path: z.string().min(1).max(256),
  /** Safe, human-readable explanation. Must never contain secret material. */
  message: z.string().min(1).max(512),
});

export const apiErrorSchema = z.object({
  code: z.enum(API_ERROR_CODES),
  message: z.string().min(1).max(512),
  requestId: z.string().min(1).max(REQUEST_ID_MAX_LENGTH).nullable(),
  details: z.array(apiErrorDetailSchema).max(50).optional(),
});

export const apiErrorEnvelopeSchema = z.object({
  error: apiErrorSchema,
});

export type ApiError = z.infer<typeof apiErrorSchema>;
export type ApiErrorDetail = z.infer<typeof apiErrorDetailSchema>;
export type ApiErrorEnvelope = z.infer<typeof apiErrorEnvelopeSchema>;

export const RUNTIME_ENVIRONMENTS = ['development', 'test', 'staging', 'production'] as const;
export type RuntimeEnvironment = (typeof RUNTIME_ENVIRONMENTS)[number];

export const DEPENDENCY_NAMES = ['database', 'redis', 'storage'] as const;
export type DependencyName = (typeof DEPENDENCY_NAMES)[number];

export const dependencyStatusSchema = z.object({
  name: z.enum(DEPENDENCY_NAMES),
  status: z.enum(['ok', 'error']),
  /** Round-trip latency of the dependency probe, in milliseconds. */
  latencyMs: z.number().int().nonnegative().nullable(),
  /** Sanitized reason. Never contains hosts, ports, credentials, or driver output. */
  message: z.string().min(1).max(256).nullable(),
});

export type DependencyStatus = z.infer<typeof dependencyStatusSchema>;

/** Liveness payload: process is running. Never depends on downstream services. */
export const livenessResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string().min(1).max(64),
  version: z.string().min(1).max(64),
  environment: z.enum(RUNTIME_ENVIRONMENTS),
  uptimeSeconds: z.number().nonnegative(),
  timestamp: z.string().datetime(),
});

export type LivenessResponse = z.infer<typeof livenessResponseSchema>;

/** Readiness payload: this instance can serve its intended workload. */
export const readinessResponseSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  service: z.string().min(1).max(64),
  version: z.string().min(1).max(64),
  environment: z.enum(RUNTIME_ENVIRONMENTS),
  uptimeSeconds: z.number().nonnegative(),
  timestamp: z.string().datetime(),
  dependencies: z.array(dependencyStatusSchema).max(20),
});

export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;

/**
 * Sanitized diagnostics payload. Intentionally excludes connection strings,
 * hostnames, ports, credentials, and any raw driver error text.
 */
export const diagnosticsResponseSchema = z.object({
  status: z.literal('ok'),
  service: z.string().min(1).max(64),
  version: z.string().min(1).max(64),
  environment: z.enum(RUNTIME_ENVIRONMENTS),
  nodeVersion: z.string().min(1).max(32),
  uptimeSeconds: z.number().nonnegative(),
  timestamp: z.string().datetime(),
  config: z.object({
    apiPort: z.number().int().positive(),
    logLevel: z.string().min(1).max(16),
    databaseTls: z.boolean(),
    databasePoolMax: z.number().int().positive(),
    redisKeyPrefixPresent: z.boolean(),
    storageForcePathStyle: z.boolean(),
    storageBucketConfigured: z.boolean(),
    bodyLimitBytes: z.number().int().positive(),
    requestTimeoutMs: z.number().int().positive(),
    allowedOriginCount: z.number().int().nonnegative(),
  }),
  dependencies: z.array(dependencyStatusSchema).max(20),
  /** PostgreSQL client pool counts. Counts only, never a connection string. */
  pool: z.object({
    total: z.number().int().nonnegative(),
    idle: z.number().int().nonnegative(),
    waiting: z.number().int().nonnegative(),
  }),
  /** Whether an alert destination is configured. The URL is never returned. */
  alerting: z.object({ configured: z.boolean() }),
  /**
   * Coarse in-process request metrics. Only bounded-cardinality labels are
   * reported: route patterns, never raw paths containing ids.
   */
  metrics: z.object({
    httpRequestsTotal: z.number().int().nonnegative(),
    httpRequestsClientError: z.number().int().nonnegative(),
    httpRequestsServerError: z.number().int().nonnegative(),
    httpRequestSlowestRouteMs: z.number().nonnegative().nullable(),
    httpRequestsByRoute: z
      .array(z.object({ route: z.string().max(128), count: z.number().int().nonnegative() }))
      .max(20),
  }),
});

export type DiagnosticsResponse = z.infer<typeof diagnosticsResponseSchema>;

/**
 * Aggregate platform state consumed by the browser. Deliberately coarse: the
 * public web surface reports reachability, never dependency-level topology.
 */
export const platformStatusSchema = z.object({
  /** `operational` = API reachable and all required dependencies ready. */
  state: z.enum(['operational', 'degraded', 'unreachable']),
  /** Number of required dependencies reporting `ok`. No names, no details. */
  healthyDependencies: z.number().int().nonnegative(),
  totalDependencies: z.number().int().nonnegative(),
  checkedAt: z.string().datetime(),
  apiVersion: z.string().max(64).nullable(),
});

export type PlatformStatus = z.infer<typeof platformStatusSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Phase 4 — identity contracts
//
// Shared request/response shapes, so the browser and the API cannot drift on what
// a valid registration or login payload is. Rules that hold throughout:
//   * no field here overrides identity or authority (no `role`, `status`,
//     `tenantId`, `verified` on an input schema — mass assignment is impossible by
//     construction rather than by a filter);
//   * passwords are bounded, never echoed back, and never part of a response;
//   * error responses use the envelope above.
// ─────────────────────────────────────────────────────────────────────────────

/** Minimum and maximum accepted password length. Argon2id cost is fixed server-side. */
export const PASSWORD_MIN_LENGTH = 12 as const;
export const PASSWORD_MAX_LENGTH = 256 as const;

/** Maximum accepted length of any email field. */
export const EMAIL_MAX_LENGTH = 254 as const;

/**
 * A password the platform will accept.
 *
 * Length is the primary defence (NIST); character-class rules are deliberately not
 * imposed because they push people toward predictable substitutions. The upper bound
 * exists so an oversized body cannot be turned into CPU exhaustion.
 */
export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Password must be at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `Password must be at most ${PASSWORD_MAX_LENGTH} characters`);

/** An email address the platform will accept. Normalisation happens server-side. */
export const emailSchema = z
  .string()
  .max(EMAIL_MAX_LENGTH)
  .trim()
  .toLowerCase()
  .regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/, 'Enter a valid email address');

/** A human-facing display name. Never used as an identifier. */
export const displayNameSchema = z.string().trim().min(1).max(120);

export const registerRequestSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
    displayName: displayNameSchema.optional(),
  })
  .strict();

export type RegisterRequest = z.infer<typeof registerRequestSchema>;

export const loginRequestSchema = z
  .object({
    email: emailSchema,
    password: passwordSchema,
  })
  .strict();

export type LoginRequest = z.infer<typeof loginRequestSchema>;

/**
 * Login outcome.
 *
 * `mfa_required` means the session exists but is not yet authorized for protected
 * routes; the client must not treat it as a completed login.
 */
export const loginResponseSchema = z.object({
  status: z.enum(['authenticated', 'mfa_required']),
  user: z.object({
    id: z.string().uuid(),
    email: z.string().max(EMAIL_MAX_LENGTH),
    displayName: z.string().max(120).nullable(),
    emailVerified: z.boolean(),
    mfaEnabled: z.boolean(),
  }),
});

export type LoginResponse = z.infer<typeof loginResponseSchema>;

/** The authenticated caller. `permissions` covers account-scope permissions only. */
export const currentUserResponseSchema = z.object({
  user: z.object({
    id: z.string().uuid(),
    email: z.string().max(EMAIL_MAX_LENGTH),
    displayName: z.string().max(120).nullable(),
    emailVerified: z.boolean(),
    status: z.enum(['pending_verification', 'active', 'suspended', 'deletion_pending']),
    mfaEnabled: z.boolean(),
    createdAt: z.string().datetime(),
  }),
  /** Tenants this user may enter, and staff scope when it applies. */
  memberships: z.array(
    z.object({
      tenantId: z.string().uuid(),
      tenantName: z.string().max(120),
      tenantSlug: z.string().max(64),
      roleId: z.string().max(64),
      status: z.enum(['active', 'suspended']),
    }),
  ),
  platformRole: z.string().max(64).nullable(),
});

export type CurrentUserResponse = z.infer<typeof currentUserResponseSchema>;

/** A session as shown in the security settings list. Never contains a secret. */
export const sessionSummarySchema = z.object({
  id: z.string().uuid(),
  createdAt: z.string().datetime(),
  lastSeenAt: z.string().datetime(),
  current: z.boolean(),
  clientLabel: z.string().max(120).nullable(),
});

export type SessionSummary = z.infer<typeof sessionSummarySchema>;

export const sessionListResponseSchema = z.object({
  sessions: z.array(sessionSummarySchema).max(200),
});

export type SessionListResponse = z.infer<typeof sessionListResponseSchema>;

/** Requesting an email verification message. Always answers generically. */
export const emailVerificationRequestSchema = z.object({ email: emailSchema }).strict();

export const emailVerificationConfirmSchema = z
  .object({ token: z.string().min(20).max(256) })
  .strict();

/** Forgot/reset password. The request half must not reveal whether an account exists. */
export const passwordForgotRequestSchema = z.object({ email: emailSchema }).strict();

export const passwordResetRequestSchema = z
  .object({ token: z.string().min(20).max(256), password: passwordSchema })
  .strict();

export const passwordChangeRequestSchema = z
  .object({
    currentPassword: passwordSchema,
    newPassword: passwordSchema,
  })
  .strict();

/** MFA enrolment challenge and confirmation. The seed is never sent back to a client. */
export const mfaConfirmRequestSchema = z.object({ code: z.string().regex(/^\d{6}$/u) }).strict();

/**
 * Step-up proof for an operation that weakens account security.
 *
 * Either the password or a current authenticator code satisfies it, and the refinement
 * enforces "at least one". A password-only rule would lock out an account that has no local
 * password (`users.password_hash` is nullable, and MFA enrolment is exactly what such an
 * account relies on), and a code-only rule would force people to buy a new phone before they
 * could turn a lost authenticator off.
 */
export const mfaDisableRequestSchema = z
  .object({
    password: passwordSchema.optional(),
    code: z
      .string()
      .regex(/^\d{6}$/u)
      .optional(),
  })
  .strict()
  .refine((value) => value.password !== undefined || value.code !== undefined, {
    message: 'Provide your password or a current authenticator code',
    path: ['password'],
  });

export const mfaVerifyRequestSchema = z.object({ code: z.string().min(6).max(32) }).strict();

export const mfaEnrollmentResponseSchema = z.object({
  /** `otpauth://` URI for the authenticator app. Contains the seed, so it is returned once. */
  otpauthUri: z.string().max(512),
  /** Base32 seed for manual entry. Returned once, never persisted in plaintext. */
  manualEntryKey: z.string().max(128),
  recoveryCodes: z.array(z.string().max(32)).max(20),
});

export type MfaEnrollmentResponse = z.infer<typeof mfaEnrollmentResponseSchema>;

/**
 * Regenerating recovery codes needs the same step-up proof as disabling MFA, so it
 * reuses that request shape instead of declaring a second, subtly different one.
 */
export const mfaRecoveryCodesRegenerateRequestSchema = mfaDisableRequestSchema;

/** Recovery codes, shown once when they are minted. Never readable again afterwards. */
export const mfaRecoveryCodesResponseSchema = z.object({
  recoveryCodes: z.array(z.string().max(32)).max(20),
});

/**
 * Acknowledgement of a request whose answer is deliberately identical for every input.
 *
 * Registration, "resend verification" and "forgot password" must not reveal whether an
 * account exists, so they answer with this fixed body and nothing else.
 */
export const acceptedResponseSchema = z.object({ status: z.literal('accepted') });

export type AcceptedResponse = z.infer<typeof acceptedResponseSchema>;

/** Registration acknowledgement. Registration never signs the caller in. */
export const registrationAcceptedResponseSchema = z.object({
  status: z.literal('pending_verification'),
});

export type RegistrationAcceptedResponse = z.infer<typeof registrationAcceptedResponseSchema>;

/** Confirmation that a single-use email token was consumed. */
export const emailVerifiedResponseSchema = z.object({ status: z.literal('verified') });

export type EmailVerifiedResponse = z.infer<typeof emailVerifiedResponseSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Phase 4 — tenancy contracts (tenants, workspaces, memberships)
//
// The identity block's rule holds here too, and here it is load-bearing: no request
// schema below accepts `tenantId`/`tenant_id`, `role`, `status`, `owner_id`, `slug`
// where the server owns that value, or `externalProjectRef` at all. `.strict()` turns
// a mass-assignment attempt into a visible 400 instead of a silently ignored field,
// which is the difference between a rejected request and an unreviewed escalator.
//
// These value sets mirror the check constraints in `0002_identity_and_tenancy.sql`
// (`tenants_status_valid`, `workspaces_status_valid`, the three membership status
// constraints, and both role catalogues). The API mirrors them so a client can render
// state without guessing; migration `0003_access_catalogue.sql` remains the runtime
// source of truth for what a role may *do*.
// ─────────────────────────────────────────────────────────────────────────────

/** `tenants.status` (0002 `tenants_status_valid`). `closed` is terminal (ADR-012 §1). */
export const TENANT_STATUSES = ['active', 'suspended', 'closed'] as const;

export type TenantStatus = (typeof TENANT_STATUSES)[number];

/** `workspaces.status` (0002 `workspaces_status_valid`). `suspended` is an operator state. */
export const WORKSPACE_STATUSES = ['active', 'archived', 'suspended'] as const;

export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

/** Membership status for both membership tables. A row is ended by status, never deleted. */
export const MEMBERSHIP_STATUSES = ['active', 'suspended', 'removed'] as const;

export type MembershipStatus = (typeof MEMBERSHIP_STATUSES)[number];

/** Roles that live in `tenant_memberships.role_id` (mirrors 0003). */
export const TENANT_ROLE_IDS = ['tenant_owner', 'tenant_admin', 'tenant_member'] as const;

export type TenantRoleId = (typeof TENANT_ROLE_IDS)[number];

/** Roles that live in `workspace_memberships.role_id` (mirrors 0003). */
export const WORKSPACE_ROLE_IDS = [
  'workspace_admin',
  'workspace_editor',
  'workspace_operator',
  'workspace_viewer',
] as const;

export type WorkspaceRoleId = (typeof WORKSPACE_ROLE_IDS)[number];

/**
 * The tenant roles a member-management route may assign.
 *
 * `tenant_owner` is deliberately absent. Making somebody an owner is ownership transfer,
 * which is its own audited, stepped-up operation (ADR-012 §4); leaving it out of this
 * schema means the attempt fails validation before any handler runs.
 */
export const ASSIGNABLE_TENANT_ROLES = ['tenant_admin', 'tenant_member'] as const;

export type AssignableTenantRole = (typeof ASSIGNABLE_TENANT_ROLES)[number];

/** Bounds on names and slugs. The slug shape mirrors `tenants_slug_shape`/`workspaces_slug_shape`. */
export const TENANT_NAME_MAX_LENGTH = 120 as const;
export const SLUG_MIN_LENGTH = 2 as const;
export const SLUG_MAX_LENGTH = 63 as const;

/** Exactly the database's slug shape: `^[a-z0-9][a-z0-9-]{1,62}$`. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,62}$/u;

/** A slug the API will store. Lower-cased and trimmed before the shape is checked. */
export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(SLUG_MIN_LENGTH)
  .max(SLUG_MAX_LENGTH)
  .regex(SLUG_PATTERN, 'Use lowercase letters, digits and dashes only');

/** A human-facing name. Never an identifier, so it is bounded but not pattern-constrained. */
export const tenantNameSchema = z
  .string()
  .trim()
  .min(1, 'Give the tenant a name')
  .max(TENANT_NAME_MAX_LENGTH);

export const workspaceNameSchema = z
  .string()
  .trim()
  .min(1, 'Give the workspace a name')
  .max(TENANT_NAME_MAX_LENGTH);

/** Member-list pagination bounds. The cap keeps one request from reading a whole tenant. */
export const MEMBER_PAGE_DEFAULT_LIMIT = 20 as const;
export const MEMBER_PAGE_MAX_LIMIT = 100 as const;
export const MEMBER_PAGE_MAX_OFFSET = 100_000 as const;

/** Offset pagination envelope, present on every paginated response. */
export const pageInfoSchema = z.object({
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
});

export type PageInfo = z.infer<typeof pageInfoSchema>;

/** Query-string pagination. Values arrive as strings, so they are coerced and bounded. */
export const memberPageQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(MEMBER_PAGE_MAX_LIMIT)
      .default(MEMBER_PAGE_DEFAULT_LIMIT),
    offset: z.coerce.number().int().min(0).max(MEMBER_PAGE_MAX_OFFSET).default(0),
  })
  .strict();

export type MemberPageQuery = z.infer<typeof memberPageQuerySchema>;

/**
 * Create a tenant. The slug is derived server-side from the name.
 *
 * There is no `slug`, `status` or `owner_id` field to send: the creator becomes the owner
 * as part of the same transaction, and the tenant starts `active`. Onboarding is one
 * transaction — tenant, owner membership and default workspace — so a failure cannot leave
 * a tenant nobody owns.
 */
export const createTenantRequestSchema = z.object({ name: tenantNameSchema }).strict();

export type CreateTenantRequest = z.infer<typeof createTenantRequestSchema>;

/** Update a tenant profile. Name and slug only: never `status` (that is suspend/close). */
export const updateTenantRequestSchema = z
  .object({
    name: tenantNameSchema.optional(),
    slug: slugSchema.optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.slug !== undefined, {
    message: 'Provide a name or a slug',
    path: ['name'],
  });

export type UpdateTenantRequest = z.infer<typeof updateTenantRequestSchema>;

export const tenantSummarySchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(TENANT_NAME_MAX_LENGTH),
  slug: z.string().regex(SLUG_PATTERN),
  status: z.enum(TENANT_STATUSES),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type TenantSummary = z.infer<typeof tenantSummarySchema>;

/** One of the caller's own memberships, as the tenant switcher needs it. */
export const tenantMembershipEntrySchema = z.object({
  tenantId: z.string().uuid(),
  tenantName: z.string().min(1).max(TENANT_NAME_MAX_LENGTH),
  tenantSlug: z.string().regex(SLUG_PATTERN),
  tenantStatus: z.enum(TENANT_STATUSES),
  role: z.enum(TENANT_ROLE_IDS),
  status: z.enum(MEMBERSHIP_STATUSES),
  joinedAt: z.string().datetime(),
});

export type TenantMembershipEntry = z.infer<typeof tenantMembershipEntrySchema>;

export const tenantListResponseSchema = z.object({
  tenants: z.array(tenantMembershipEntrySchema).max(100),
});

export type TenantListResponse = z.infer<typeof tenantListResponseSchema>;

/**
 * A tenant member, as a member-administration screen sees it.
 *
 * `email` is null rather than absent when the caller may not read contact details, so the
 * response shape does not depend on the caller's authority: a client cannot infer anything
 * from a missing key, and a projection that dropped the field would silently change its type.
 */
export const tenantMemberSchema = z.object({
  userId: z.string().uuid(),
  role: z.enum(TENANT_ROLE_IDS),
  status: z.enum(MEMBERSHIP_STATUSES),
  displayName: z.string().max(TENANT_NAME_MAX_LENGTH).nullable(),
  email: z.string().max(EMAIL_MAX_LENGTH).nullable(),
  joinedAt: z.string().datetime(),
});

export type TenantMember = z.infer<typeof tenantMemberSchema>;

export const tenantMembersResponseSchema = z.object({
  members: z.array(tenantMemberSchema).max(MEMBER_PAGE_MAX_LIMIT),
  page: pageInfoSchema,
});

export type TenantMembersResponse = z.infer<typeof tenantMembersResponseSchema>;

/** Change a tenant member's role. `tenant_owner` is not assignable here (see above). */
export const updateTenantMemberRequestSchema = z
  .object({ role: z.enum(ASSIGNABLE_TENANT_ROLES) })
  .strict();

export type UpdateTenantMemberRequest = z.infer<typeof updateTenantMemberRequestSchema>;

/**
 * Hand a tenant to another member.
 *
 * The recipient is named by user id and nothing else: the tenant comes from the path and the
 * verified request context, the role granted is always `tenant_owner`, and the role the caller
 * keeps is product policy rather than a request field. `password` and `code` carry the step-up
 * proof — the account password, or a current authenticator code — and are never persisted or
 * logged. Supplying neither is not a validation error here: the service refuses it as a failed
 * step-up, which is audited and rate limited.
 */
export const transferTenantOwnershipRequestSchema = z
  .object({
    userId: z.string().uuid(),
    password: z.string().min(1).max(PASSWORD_MAX_LENGTH).optional(),
    code: z.string().min(1).max(16).optional(),
  })
  .strict();

export type TransferTenantOwnershipRequest = z.infer<typeof transferTenantOwnershipRequestSchema>;

/** Create a workspace. `tenantId` comes from the path and the context, never from the body. */
export const createWorkspaceRequestSchema = z.object({ name: workspaceNameSchema }).strict();

export type CreateWorkspaceRequest = z.infer<typeof createWorkspaceRequestSchema>;

/**
 * Update a workspace profile.
 *
 * No `tenantId`: a workspace cannot move between tenants (ADR-012 §2), so the field does
 * not exist to be sent. `.strict()` refuses it rather than ignoring it.
 */
export const updateWorkspaceRequestSchema = z
  .object({
    name: workspaceNameSchema.optional(),
    slug: slugSchema.optional(),
  })
  .strict()
  .refine((value) => value.name !== undefined || value.slug !== undefined, {
    message: 'Provide a name or a slug',
    path: ['name'],
  });

export type UpdateWorkspaceRequest = z.infer<typeof updateWorkspaceRequestSchema>;

export const workspaceSummarySchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(TENANT_NAME_MAX_LENGTH),
  slug: z.string().regex(SLUG_PATTERN),
  status: z.enum(WORKSPACE_STATUSES),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;

/**
 * The automation environment binding (ADR-012 §6).
 *
 * `externalProjectRef` is `z.null()`, not `z.string().nullable()`, and the state set is the
 * two unprovisioned values. That is the phase boundary written into the contract: this API
 * cannot express a provisioned environment, so no client can come to depend on one.
 */
export const automationBindingSchema = z.object({
  provider: z.string().min(1).max(32),
  state: z.enum(['unassigned', 'not_provisioned']),
  externalProjectRef: z.null(),
});

export type AutomationBinding = z.infer<typeof automationBindingSchema>;

export const workspaceDetailResponseSchema = z.object({
  workspace: workspaceSummarySchema,
  automationBinding: automationBindingSchema,
});

export type WorkspaceDetailResponse = z.infer<typeof workspaceDetailResponseSchema>;

export const workspaceListResponseSchema = z.object({
  workspaces: z.array(workspaceSummarySchema).max(200),
});

export type WorkspaceListResponse = z.infer<typeof workspaceListResponseSchema>;

/** A workspace member. Only members whose tenant membership is active are listed at all. */
export const workspaceMemberSchema = z.object({
  userId: z.string().uuid(),
  role: z.enum(WORKSPACE_ROLE_IDS),
  status: z.enum(MEMBERSHIP_STATUSES),
  displayName: z.string().max(TENANT_NAME_MAX_LENGTH).nullable(),
  joinedAt: z.string().datetime(),
});

export type WorkspaceMember = z.infer<typeof workspaceMemberSchema>;

export const workspaceMembersResponseSchema = z.object({
  members: z.array(workspaceMemberSchema).max(200),
});

export type WorkspaceMembersResponse = z.infer<typeof workspaceMembersResponseSchema>;

/** Add an existing tenant member to a workspace. Invitations are a separate flow. */
export const addWorkspaceMemberRequestSchema = z
  .object({
    userId: z.string().uuid(),
    role: z.enum(WORKSPACE_ROLE_IDS),
  })
  .strict();

export type AddWorkspaceMemberRequest = z.infer<typeof addWorkspaceMemberRequestSchema>;

export const updateWorkspaceMemberRequestSchema = z
  .object({ role: z.enum(WORKSPACE_ROLE_IDS) })
  .strict();

export type UpdateWorkspaceMemberRequest = z.infer<typeof updateWorkspaceMemberRequestSchema>;

// ─────────────────────────────────────────────────────────────────────────────
// Phase 4 — invitation contracts (INV-131…150)
//
// An invitation is a single-use bearer grant. Three rules are encoded here rather
// than trusted to the handlers:
//
//  1. **No authority in the body.** Neither create schema accepts `tenantId`,
//     `workspaceId`, `invitedBy`, `token`, `status` or `expiresAt`: the tenant and
//     workspace come from the path (and are re-verified by the guards), the token is
//     minted server-side, and the lifetime is a server constant. `.strict()` turns an
//     attempt to send one into a visible 400.
//  2. **The role names a scope.** There are two create schemas because there are two
//     role catalogues, and `tenant_owner` is absent from both: ownership is transferred
//     through its own audited flow, never granted by an invitation (ADR-012 §4).
//  3. **The token only ever travels one way.** It appears in an invite request schema
//     nowhere, and in the acceptance schema only as input. No response schema below
//     has a token field, so a token cannot be echoed back by accident.
// ─────────────────────────────────────────────────────────────────────────────

/** `invitations.scope` (0002 `invitations_scope_valid`). */
export const INVITATION_SCOPES = ['tenant', 'workspace'] as const;

export type InvitationScope = (typeof INVITATION_SCOPES)[number];

/** `invitations.status` (0002 `invitations_status_valid`). */
export const INVITATION_STATUSES = ['pending', 'accepted', 'revoked', 'expired'] as const;

export type InvitationStatus = (typeof INVITATION_STATUSES)[number];

/**
 * Every role an invitation row may name: the whole tenant and workspace catalogues.
 *
 * `tenant_owner` is listed because the *column* can hold it (it is a foreign key to
 * `roles`), which keeps the response schema able to describe a row this API did not
 * create. It is still not assignable: see `ASSIGNABLE_TENANT_ROLES` and the two create
 * schemas, where it cannot be sent at all.
 */
export const INVITATION_ROLE_IDS = [
  'tenant_owner',
  'tenant_admin',
  'tenant_member',
  'workspace_admin',
  'workspace_editor',
  'workspace_operator',
  'workspace_viewer',
] as const;

export type InvitationRoleId = (typeof INVITATION_ROLE_IDS)[number];

/** An invitation token is 32 random bytes in base64url: 43 characters, no padding. */
export const INVITATION_TOKEN_MIN_LENGTH = 43;
export const INVITATION_TOKEN_MAX_LENGTH = 43;

/**
 * Shape of a token the API will even look up.
 *
 * Checked before any statement runs, so a malformed value cannot become a driver error
 * or an extra round trip. Because the lookup is by SHA-256 of the value, a syntactically
 * valid token that exists on no row answers exactly as a malformed one.
 */
export const INVITATION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export const invitationTokenSchema = z
  .string()
  .trim()
  .length(INVITATION_TOKEN_MIN_LENGTH)
  .regex(INVITATION_TOKEN_PATTERN, 'Not an invitation token');

/** Upper bound on a return path. Long enough for a deep link, short enough to bound a URL. */
export const RETURN_PATH_MAX_LENGTH = 2048;

/**
 * True only for a path that stays on this origin.
 *
 * "Relative" is the rule, and it is stricter than a protocol allowlist on purpose: an
 * allowlist has to enumerate every deployment's UI origin, while a relative path cannot
 * name a second origin at all. The two classic escapes are refused explicitly —
 * protocol-relative `//host` (which a browser reads as another host) and a leading
 * backslash, which some clients normalise into a slash. Percent-encoding is decoded
 * best-effort before the check so `/%2F%2Fhost` cannot slip through, and control
 * characters are refused because this value can end up in a `Location` header.
 */
export function isSafeReturnPath(value: string): boolean {
  if (value.length === 0 || value.length > RETURN_PATH_MAX_LENGTH) {
    return false;
  }
  // Rejecting control characters is the point here: this value can be reflected into a
  // `Location` header, so `no-control-regex` is satisfied by the intent, not violated by it.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    return false;
  }
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // A value that cannot be decoded is not trusted; the raw form is checked below.
    decoded = value;
  }
  for (const candidate of [value, decoded]) {
    if (!candidate.startsWith('/') || candidate.startsWith('//') || candidate.includes('\\')) {
      return false;
    }
  }
  return true;
}

/** A return path a client may ask to be redirected to after accepting. */
export const returnPathSchema = z
  .string()
  .trim()
  .max(RETURN_PATH_MAX_LENGTH)
  .refine(isSafeReturnPath, { message: 'Return path must be a path on this origin' });

/** Invite somebody into the tenant itself. `tenant_owner` is not assignable here. */
export const createTenantInvitationRequestSchema = z
  .object({
    email: emailSchema,
    role: z.enum(ASSIGNABLE_TENANT_ROLES),
  })
  .strict();

export type CreateTenantInvitationRequest = z.infer<typeof createTenantInvitationRequestSchema>;

/** Invite somebody into one workspace. The tenant comes from the path. */
export const createWorkspaceInvitationRequestSchema = z
  .object({
    email: emailSchema,
    role: z.enum(WORKSPACE_ROLE_IDS),
  })
  .strict();

export type CreateWorkspaceInvitationRequest = z.infer<
  typeof createWorkspaceInvitationRequestSchema
>;

/** Change the role a *pending* invitation offers. The token is reissued, so this is not free. */
export const updateTenantInvitationRequestSchema = z
  .object({ role: z.enum(ASSIGNABLE_TENANT_ROLES) })
  .strict();

export type UpdateTenantInvitationRequest = z.infer<typeof updateTenantInvitationRequestSchema>;

export const updateWorkspaceInvitationRequestSchema = z
  .object({ role: z.enum(WORKSPACE_ROLE_IDS) })
  .strict();

export type UpdateWorkspaceInvitationRequest = z.infer<
  typeof updateWorkspaceInvitationRequestSchema
>;

/**
 * Accept an invitation.
 *
 * The token is the authority; `returnPath` is a *preference* the server validates and may
 * replace, never a destination it trusts. There is deliberately no `tenantId`,
 * `workspaceId`, `userId` or `email`: the token is bound to one target, and the account is
 * the verified session, so nothing in the body can retarget the grant.
 */
export const acceptInvitationRequestSchema = z
  .object({
    token: invitationTokenSchema,
    returnPath: returnPathSchema.optional(),
  })
  .strict();

export type AcceptInvitationRequest = z.infer<typeof acceptInvitationRequestSchema>;

/**
 * A pending or finished invitation, as an administrator sees it.
 *
 * No token, no hash, no link: an administrator can revoke or resend, and neither needs
 * the bearer value. `email` is the normalised address the invitation was addressed to,
 * which the inviter supplied in the first place.
 */
export const invitationSchema = z.object({
  id: z.string().uuid(),
  scope: z.enum(INVITATION_SCOPES),
  workspaceId: z.string().uuid().nullable(),
  email: z.string().max(EMAIL_MAX_LENGTH),
  role: z.enum(INVITATION_ROLE_IDS),
  status: z.enum(INVITATION_STATUSES),
  createdAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  revokedAt: z.string().datetime().nullable(),
  acceptedAt: z.string().datetime().nullable(),
});

export type Invitation = z.infer<typeof invitationSchema>;

export const invitationListResponseSchema = z.object({
  invitations: z.array(invitationSchema).max(200),
});

export type InvitationListResponse = z.infer<typeof invitationListResponseSchema>;

/**
 * What acceptance yields.
 *
 * The membership is named by the tenant the token was bound to and, for a
 * workspace-scope invitation, the workspace it named. `redirectPath` is always a
 * same-origin path (see `isSafeReturnPath`), so a client may navigate to it without
 * re-checking, and it is the only field in this schema a client influenced.
 */
export const acceptInvitationResponseSchema = z.object({
  tenantId: z.string().uuid(),
  tenantName: z.string().min(1).max(TENANT_NAME_MAX_LENGTH),
  workspaceId: z.string().uuid().nullable(),
  role: z.enum(INVITATION_ROLE_IDS),
  membershipStatus: z.literal('active'),
  redirectPath: z.string().max(RETURN_PATH_MAX_LENGTH).refine(isSafeReturnPath),
});

export type AcceptInvitationResponse = z.infer<typeof acceptInvitationResponseSchema>;

/**
 * Phase 5 — the automation integration's public vocabulary.
 *
 * `state` is the same five-word vocabulary the server-side capability registry uses, on purpose: a
 * client that rendered `LICENSE_GATED` as "available" would be lying on the server's behalf, so the
 * words are shared rather than translated.
 */
export const ACTIVEPIECES_CAPABILITY_STATES = [
  'AVAILABLE',
  'LICENSE_GATED',
  'INFRA_BLOCKED',
  'NOT_CONFIGURED',
  'NOT_IMPLEMENTED',
] as const;

export type ActivepiecesCapabilityState = (typeof ACTIVEPIECES_CAPABILITY_STATES)[number];

export const activepiecesCapabilityEntrySchema = z.object({
  id: z.string().min(1).max(64),
  state: z.enum(ACTIVEPIECES_CAPABILITY_STATES),
  /** Operator-facing sentence. Never contains a credential, a URL, or a vendor stack trace. */
  detail: z.string().max(400),
});

export type ActivepiecesCapabilityEntry = z.infer<typeof activepiecesCapabilityEntrySchema>;

export const activepiecesCapabilitiesResponseSchema = z.object({
  version: z.string().min(1).max(32),
  edition: z.string().max(32).nullable(),
  licenceConfirmed: z.boolean(),
  phase3IngressReady: z.boolean(),
  capabilities: z.array(activepiecesCapabilityEntrySchema).max(32),
});

export type ActivepiecesCapabilitiesResponse = z.infer<
  typeof activepiecesCapabilitiesResponseSchema
>;

/**
 * The workspace's automation status.
 *
 * `embed.origin` is the approved public iframe origin, or null when none is configured. It is the
 * only vendor location a browser is ever told about, and it is an origin, not an internal URL.
 */
export const activepiecesStatusResponseSchema = z.object({
  version: z.string().min(1).max(32),
  reachable: z.boolean(),
  healthy: z.boolean(),
  latencyMs: z.number().int().nonnegative(),
  licenceConfirmed: z.boolean(),
  phase3IngressReady: z.boolean(),
  binding: z.object({
    state: z.string().min(1).max(32),
    provisioned: z.boolean(),
  }),
  embed: z.object({
    available: z.boolean(),
    refusalCode: z.string().max(64).nullable(),
    keyId: z.string().max(64).nullable(),
    origin: z.string().max(2048).nullable(),
  }),
});

export type ActivepiecesStatusResponse = z.infer<typeof activepiecesStatusResponseSchema>;

/**
 * A minted embed session.
 *
 * The token is a short-lived JWT handed straight to the pinned SDK. It is never stored by the
 * client, and `kid` is included so an operator can correlate an incident with a signing key without
 * ever seeing the token itself.
 */
export const activepiecesEmbedSessionResponseSchema = z.object({
  token: z.string().min(20).max(8192),
  kid: z.string().min(8).max(64),
  expiresAt: z.string().datetime(),
  role: z.enum(['ADMIN', 'EDITOR', 'VIEWER']),
});

export type ActivepiecesEmbedSessionResponse = z.infer<
  typeof activepiecesEmbedSessionResponseSchema
>;

/**
 * Flow and run identifiers crossing the SaaS boundary.
 *
 * Opaque, and validated as opaque: the pattern is a shape check, never a decode. An identifier from
 * another workspace is not distinguishable here — that check belongs to the binding, in the database,
 * and a format rule that tried to encode ownership would be a second, weaker authority.
 */
export const ACTIVEPIECES_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/u;

export const activepiecesIdSchema = z
  .string()
  .min(8)
  .max(64)
  .refine((value) => ACTIVEPIECES_ID_PATTERN.test(value));

export const activepiecesFlowListQuerySchema = z
  .object({
    cursor: z.string().max(256).optional(),
    // Bounded on purpose: an unbounded page size is a denial-of-service primitive aimed at the
    // vendor, and the vendor's own limits are not ours to spend.
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();

export type ActivepiecesFlowListQuery = z.infer<typeof activepiecesFlowListQuerySchema>;

export const activepiecesRunListQuerySchema = activepiecesFlowListQuerySchema
  .extend({
    // Narrowing to one flow is an optimization, never an authorization: the flow is still resolved
    // against the workspace's project.
    flowId: activepiecesIdSchema.optional(),
  })
  .strict();

export type ActivepiecesRunListQuery = z.infer<typeof activepiecesRunListQuerySchema>;

export const activepiecesFlowSummarySchema = z.object({
  id: activepiecesIdSchema,
  displayName: z.string().max(256),
  enabled: z.boolean(),
  updatedAt: z.string().datetime().nullable(),
});

export type ActivepiecesFlowSummary = z.infer<typeof activepiecesFlowSummarySchema>;

export const activepiecesFlowListResponseSchema = z.object({
  flows: z.array(activepiecesFlowSummarySchema).max(50),
  nextCursor: z.string().max(256).nullable(),
});

export type ActivepiecesFlowListResponse = z.infer<typeof activepiecesFlowListResponseSchema>;

/**
 * A run, as a SaaS client may see it.
 *
 * Deliberately lean: status, timing, and a failure flag. Step inputs and outputs are vendor payloads
 * that can contain customer data and connection-derived values; they are not part of this contract and
 * must not be added to it without a data-handling decision.
 */
export const activepiecesRunSummarySchema = z.object({
  id: activepiecesIdSchema,
  flowId: activepiecesIdSchema,
  status: z.enum(['RUNNING', 'SUCCEEDED', 'FAILED', 'TIMEOUT', 'CANCELED', 'QUEUED']),
  startedAt: z.string().datetime().nullable(),
  finishedAt: z.string().datetime().nullable(),
});

export type ActivepiecesRunSummary = z.infer<typeof activepiecesRunSummarySchema>;

export const activepiecesRunListResponseSchema = z.object({
  runs: z.array(activepiecesRunSummarySchema).max(50),
  nextCursor: z.string().max(256).nullable(),
});

export type ActivepiecesRunListResponse = z.infer<typeof activepiecesRunListResponseSchema>;

/**
 * A connection, as metadata only.
 *
 * `.strict()` is load-bearing: the vendor's connection record contains an `auth`-shaped value, and a
 * schema that tolerated extra keys would let a later "just add one field" change carry a credential
 * into a SaaS response. A connection secret belongs to Activepieces and must never enter this
 * database or this payload (P5-155, P5-156).
 */
export const activepiecesConnectionSummarySchema = z
  .object({
    id: activepiecesIdSchema,
    displayName: z.string().max(256),
    pieceName: z.string().max(128).nullable(),
    /** True when the vendor reports the connection as usable; never a copy of its credentials. */
    healthy: z.boolean(),
  })
  .strict();

export type ActivepiecesConnectionSummary = z.infer<typeof activepiecesConnectionSummarySchema>;

export const activepiecesConnectionListResponseSchema = z.object({
  connections: z.array(activepiecesConnectionSummarySchema).max(50),
  nextCursor: z.string().max(256).nullable(),
});

export type ActivepiecesConnectionListResponse = z.infer<
  typeof activepiecesConnectionListResponseSchema
>;

// ─────────────────────────────────────────────────────────────────────────────
// Phase 6 — the automation template marketplace.
//
// Two audiences share one catalogue, and the schemas are split accordingly. An admin schema may
// carry staff-only facts (the private object key, the validation summary); a marketplace schema may
// not, and it is `.strict()` so an added field is a build error rather than a quiet leak. The split
// is the schema-level half of the rule; the SQL half is that `automation_template_versions` is
// unreadable to a customer except for the version their entry currently publishes.
// ─────────────────────────────────────────────────────────────────────────────

/** Lifecycle states of a catalogue entry, in the order they are normally reached. */
export const TEMPLATE_STATUSES = ['draft', 'in_review', 'published', 'archived'] as const;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

/**
 * The outcome of static package validation.
 *
 * `valid_with_warnings` is publishable, after the administrator acknowledges the warnings;
 * `compatibility_unverified` says the package is structurally sound but nothing in this deployment
 * can confirm the workflow format, which is the honest state while no licensed instance exists.
 */
export const TEMPLATE_VALIDATION_STATUSES = [
  'valid',
  'valid_with_warnings',
  'invalid',
  'compatibility_unverified',
] as const;
export type TemplateValidationStatus = (typeof TEMPLATE_VALIDATION_STATUSES)[number];

/** Whether the workflow payload has been checked against a real Activepieces export. */
export const TEMPLATE_WORKFLOW_FORMAT_STATUSES = [
  'verified',
  'unverified',
  'incompatible',
] as const;
export type TemplateWorkflowFormatStatus = (typeof TEMPLATE_WORKFLOW_FORMAT_STATUSES)[number];

/** Display metadata only. Nothing here grants an entitlement; Phase 8 owns billing. */
export const TEMPLATE_PRICING_TYPES = ['free', 'included', 'paid', 'custom'] as const;
export type TemplatePricingType = (typeof TEMPLATE_PRICING_TYPES)[number];

export const TEMPLATE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{2,63}$/u;
export const TEMPLATE_CATEGORY_PATTERN = /^[a-z][a-z0-9-]{1,31}$/u;
export const TEMPLATE_SEMVER_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;
/** A max bound may name a series (`0.95.x`), because that is how a vendor range is usually stated. */
export const TEMPLATE_VERSION_RANGE_PATTERN = /^[0-9]+\.[0-9]+(\.[0-9]+|\.[xX])?$/u;

export const templateSlugSchema = z.string().min(3).max(64).regex(TEMPLATE_SLUG_PATTERN);
export const templateCategorySchema = z.string().min(2).max(32).regex(TEMPLATE_CATEGORY_PATTERN);
export const templateSemverSchema = z.string().max(32).regex(TEMPLATE_SEMVER_PATTERN);
export const templateVersionRangeSchema = z.string().max(32).regex(TEMPLATE_VERSION_RANGE_PATTERN);

export const templateTagSchema = z
  .string()
  .min(2)
  .max(32)
  .regex(/^[a-z0-9][a-z0-9-]*$/u);

export const templatePricingSchema = z
  .object({
    type: z.enum(TEMPLATE_PRICING_TYPES),
    /** Present only for `paid`; the database enforces the same rule. */
    amount: z.number().min(0).max(1_000_000).nullable().optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .nullable()
      .optional(),
    note: z.string().max(280).nullable().optional(),
  })
  .strict();

export type TemplatePricing = z.infer<typeof templatePricingSchema>;

const templateMetadataShape = {
  name: z.string().min(3).max(120),
  summary: z.string().min(10).max(280),
  description: z.string().max(8000),
  category: templateCategorySchema,
  tags: z.array(templateTagSchema).max(20),
  pricing: templatePricingSchema,
} as const;

/**
 * Creates a draft. Every field is catalogue metadata; the package arrives later, in its own request,
 * because uploading bytes and describing them are different failures and deserve different answers.
 */
export const createTemplateRequestSchema = z
  .object({
    slug: templateSlugSchema,
    ...templateMetadataShape,
  })
  .strict();

export type CreateTemplateRequest = z.infer<typeof createTemplateRequestSchema>;

/**
 * Edits draft metadata.
 *
 * The slug is not editable: it is the customer-facing address and the lookup key for published
 * templates, so changing it would silently break every link that already points at the template.
 * A new address means a new template.
 */
export const updateTemplateRequestSchema = z
  .object({
    name: templateMetadataShape.name.optional(),
    summary: templateMetadataShape.summary.optional(),
    description: templateMetadataShape.description.optional(),
    category: templateMetadataShape.category.optional(),
    tags: templateMetadataShape.tags.optional(),
    pricing: templateMetadataShape.pricing.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

export type UpdateTemplateRequest = z.infer<typeof updateTemplateRequestSchema>;

/** Publishing names the version explicitly; there is no implicit "latest". */
export const publishTemplateRequestSchema = z.object({ versionId: z.string().uuid() }).strict();

export type PublishTemplateRequest = z.infer<typeof publishTemplateRequestSchema>;

/**
 * A stored version, as platform staff see it.
 *
 * `storageObjectKey` is staff-only on purpose: it is an internal reference to a private object and
 * is never part of a marketplace schema. `validationSummary` carries redacted findings, never a
 * detected value.
 */
export const templateVersionSummarySchema = z
  .object({
    id: z.string().uuid(),
    version: templateSemverSchema,
    packageSchemaVersion: z.number().int().min(1).max(1),
    activepiecesMinVersion: templateVersionRangeSchema,
    activepiecesMaxVersion: templateVersionRangeSchema.nullable(),
    requiredPieces: z.array(z.string().max(128)).max(50),
    setupInstructions: z.array(z.string().max(1000)).max(30),
    storageObjectKey: z.string().min(1).max(512),
    sha256Checksum: z.string().regex(/^[0-9a-f]{64}$/u),
    compressedSizeBytes: z.number().int().positive(),
    validationStatus: z.enum(TEMPLATE_VALIDATION_STATUSES),
    workflowFormatStatus: z.enum(TEMPLATE_WORKFLOW_FORMAT_STATUSES),
    createdAt: z.string().datetime(),
  })
  .strict();

export type TemplateVersionSummary = z.infer<typeof templateVersionSummarySchema>;

/** A staff-facing validation finding. `code` is stable; `message` is safe prose. */
export const templateValidationFindingSchema = z
  .object({
    code: z.string().min(1).max(64),
    severity: z.enum(['error', 'warning']),
    path: z.string().max(256).nullable(),
    message: z.string().min(1).max(512),
  })
  .strict();

export type TemplateValidationFinding = z.infer<typeof templateValidationFindingSchema>;

export const adminTemplateSummarySchema = z
  .object({
    id: z.string().uuid(),
    slug: templateSlugSchema,
    name: z.string().max(120),
    summary: z.string().max(280),
    category: templateCategorySchema,
    tags: z.array(templateTagSchema).max(20),
    status: z.enum(TEMPLATE_STATUSES),
    publishedVersion: templateSemverSchema.nullable(),
    latestVersion: templateSemverSchema.nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    publishedAt: z.string().datetime().nullable(),
  })
  .strict();

export type AdminTemplateSummary = z.infer<typeof adminTemplateSummarySchema>;

export const adminTemplateDetailSchema = adminTemplateSummarySchema
  .extend({
    description: z.string().max(8000),
    pricing: templatePricingSchema,
    versions: z.array(templateVersionSummarySchema).max(100),
  })
  .strict();

export type AdminTemplateDetail = z.infer<typeof adminTemplateDetailSchema>;

export const ADMIN_TEMPLATE_LIST_MAX_PAGE_SIZE = 100;
export const MARKETPLACE_MAX_PAGE_SIZE = 50;

export const adminTemplateListQuerySchema = z
  .object({
    status: z.enum(TEMPLATE_STATUSES).optional(),
    query: z.string().max(120).optional(),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    pageSize: z.coerce.number().int().min(1).max(ADMIN_TEMPLATE_LIST_MAX_PAGE_SIZE).default(20),
  })
  .strict();

export type AdminTemplateListQuery = z.infer<typeof adminTemplateListQuerySchema>;

export const adminTemplateListResponseSchema = z
  .object({
    templates: z.array(adminTemplateSummarySchema).max(ADMIN_TEMPLATE_LIST_MAX_PAGE_SIZE),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1).max(ADMIN_TEMPLATE_LIST_MAX_PAGE_SIZE),
    total: z.number().int().min(0),
  })
  .strict();

export type AdminTemplateListResponse = z.infer<typeof adminTemplateListResponseSchema>;

export const adminTemplateVersionListResponseSchema = z
  .object({ versions: z.array(templateVersionSummarySchema).max(100) })
  .strict();

export type AdminTemplateVersionListResponse = z.infer<
  typeof adminTemplateVersionListResponseSchema
>;

/**
 * The upload response: what the validator decided, before anything is published.
 *
 * It is returned even when validation failed, because an administrator needs the reasons; a request
 * that stored an unusable package answers 400 with the same `findings` shape inside `details`.
 */
export const templatePackageUploadResponseSchema = z
  .object({
    version: templateVersionSummarySchema,
    findings: z.array(templateValidationFindingSchema).max(50),
    /** True only when the version may be published without further acknowledgement. */
    publishable: z.boolean(),
  })
  .strict();

export type TemplatePackageUploadResponse = z.infer<typeof templatePackageUploadResponseSchema>;

/**
 * The customer-facing catalogue entry.
 *
 * Deliberately narrower than the admin schema: no id, no storage reference, no validation internals.
 * The version shown is the version currently published, because a superseded package is not a
 * customer artefact.
 */
export const marketplaceTemplateSummarySchema = z
  .object({
    slug: templateSlugSchema,
    name: z.string().max(120),
    summary: z.string().max(280),
    category: templateCategorySchema,
    tags: z.array(templateTagSchema).max(20),
    version: templateSemverSchema,
    pricing: templatePricingSchema,
    publishedAt: z.string().datetime(),
    /** Always false while the deployment cannot import a package; never optimistically true. */
    deploymentReady: z.boolean(),
  })
  .strict();

export type MarketplaceTemplateSummary = z.infer<typeof marketplaceTemplateSummarySchema>;

export const marketplaceTemplateListQuerySchema = z
  .object({
    query: z.string().max(120).optional(),
    category: templateCategorySchema.optional(),
    tag: templateTagSchema.optional(),
    sort: z.enum(['newest', 'name']).default('newest'),
    page: z.coerce.number().int().min(1).max(1000).default(1),
    pageSize: z.coerce.number().int().min(1).max(MARKETPLACE_MAX_PAGE_SIZE).default(20),
  })
  .strict();

export type MarketplaceTemplateListQuery = z.infer<typeof marketplaceTemplateListQuerySchema>;

export const marketplaceTemplateListResponseSchema = z
  .object({
    templates: z.array(marketplaceTemplateSummarySchema).max(MARKETPLACE_MAX_PAGE_SIZE),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1).max(MARKETPLACE_MAX_PAGE_SIZE),
    total: z.number().int().min(0),
  })
  .strict();

export type MarketplaceTemplateListResponse = z.infer<typeof marketplaceTemplateListResponseSchema>;

/** The customer-facing detail, including the honest availability answer for this environment. */
export const marketplaceTemplateDetailSchema = marketplaceTemplateSummarySchema
  .extend({
    description: z.string().max(8000),
    /** Reconciliation declarations carried from the package manifest, shown as requirements. */
    activepiecesMinVersion: templateVersionRangeSchema,
    activepiecesMaxVersion: templateVersionRangeSchema.nullable(),
    requiredPieces: z.array(z.string().max(128)).max(50),
    setupInstructions: z.array(z.string().max(1000)).max(30),
    deployment: z.lazy(() => templateDeploymentPreflightResponseSchema),
  })
  .strict();

export type MarketplaceTemplateDetail = z.infer<typeof marketplaceTemplateDetailSchema>;

/**
 * The deployment answer.
 *
 * `ready` is computed from the live Phase 5 capability registry, never from a route existing or a
 * configuration variable being set. `blockedCapabilities` names what is missing, so the UI can
 * explain the block instead of implying the feature is around the corner.
 */
export const templateDeploymentPreflightResponseSchema = z
  .object({
    ready: z.boolean(),
    code: z.enum(['TEMPLATE_DEPLOYMENT_UNAVAILABLE']).nullable(),
    blockedCapabilities: z
      .array(z.enum(['LICENCE', 'PROJECT_PROVISIONING', 'WORKFLOW_IMPORT', 'ACTIVATION_INGRESS']))
      .max(4),
    message: z.string().min(1).max(512),
  })
  .strict();

export type TemplateDeploymentPreflightResponse = z.infer<
  typeof templateDeploymentPreflightResponseSchema
>;
/**
 * One published version, as a customer sees it.
 *
 * Same rule as the detail schema: no storage reference, no validation internals, no draft state.
 */
export const marketplaceTemplateVersionSchema = z
  .object({
    slug: templateSlugSchema,
    version: templateSemverSchema,
    activepiecesMinVersion: templateVersionRangeSchema,
    activepiecesMaxVersion: templateVersionRangeSchema.nullable(),
    requiredPieces: z.array(z.string().max(128)).max(50),
    setupInstructions: z.array(z.string().max(1000)).max(30),
    publishedAt: z.string().datetime(),
  })
  .strict();

export type MarketplaceTemplateVersion = z.infer<typeof marketplaceTemplateVersionSchema>;
// ─────────────────────────────────────────────────────────────────────────────
// Phase 6 — the template package manifest (schema version 1).
//
// The manifest lives in the contracts package because it is a published format: an administrator
// packaging a template outside this UI needs the same rules the upload endpoint applies. It is
// deliberately not extensible — `.strict()` means an unknown field is an error, not a field a future
// version silently ignores.
//
// What the manifest is *not*: it is not the workflow format. The workflow payload it points at is
// Activepieces' own export format, and this deployment has no licensed instance to verify that
// format against, so its compatibility status is recorded as `unverified` rather than assumed.
// ─────────────────────────────────────────────────────────────────────────────

export const TEMPLATE_PACKAGE_SCHEMA_VERSION = 1;

/** A workflow file reference: a plain relative JSON file name at the package root. */
export const templateWorkflowFileSchema = z
  .string()
  .min(5)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/u);

/** A piece name as the vendor spells it. Loose on purpose: the installed inventory is unverified. */
export const templatePieceNameSchema = z
  .string()
  .min(2)
  .max(128)
  .regex(/^[@A-Za-z0-9][A-Za-z0-9._/-]*$/u);

export const templateManifestSchema = z
  .object({
    packageSchemaVersion: z.literal(TEMPLATE_PACKAGE_SCHEMA_VERSION),
    templateSlug: templateSlugSchema,
    version: templateSemverSchema,

    /** Listing metadata: advisory, because the platform catalogue decides what a customer reads. */
    name: z.string().min(3).max(120),
    summary: z.string().min(10).max(280),
    description: z.string().max(8000).optional(),
    category: templateCategorySchema,
    tags: z.array(templateTagSchema).max(20).optional(),

    activepieces: z
      .object({
        minVersion: templateVersionRangeSchema,
        maxVersion: templateVersionRangeSchema.optional(),
        requiredPieces: z.array(templatePieceNameSchema).max(50).default([]),
      })
      .strict(),

    setupInstructions: z.array(z.string().min(1).max(1000)).max(30).default([]),

    workflowFile: templateWorkflowFileSchema,
    /** Optional documentation file inside the package, declared so the validator can check it exists. */
    readmeFile: z
      .string()
      .min(4)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/u)
      .optional(),
  })
  .strict();

export type TemplateManifest = z.infer<typeof templateManifestSchema>;

/** The manifest file name is fixed; a package cannot decide what its own manifest is called. */
export const TEMPLATE_MANIFEST_FILE_NAME = 'manifest.json';

/** Extensions a package may contain anywhere. Executables are absent by construction. */
export const TEMPLATE_PACKAGE_ALLOWED_EXTENSIONS = [
  '.json',
  '.md',
  '.txt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
] as const;

/** Extensions permitted under `assets/` only, and never at the package root. */
export const TEMPLATE_PACKAGE_ASSET_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.md',
  '.txt',
] as const;

/**
 * Extensions refused with a named reason.
 *
 * The allowlist above already excludes these; this list exists so the refusal can say *why* rather
 * than report an unexpected file, which is the difference between an administrator fixing a package
 * and an administrator guessing.
 */
export const TEMPLATE_PACKAGE_FORBIDDEN_EXTENSIONS = [
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bat',
  '.cmd',
  '.com',
  '.scr',
  '.msi',
  '.ps1',
  '.psm1',
  '.sh',
  '.bash',
  '.zsh',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.py',
  '.rb',
  '.php',
  '.pl',
  '.jar',
  '.class',
  '.wasm',
  '.vbs',
  '.wsf',
  '.svg',
  '.html',
  '.htm',
  '.hta',
  '.lnk',
  '.url',
  '.desktop',
  '.apk',
  '.dmg',
  '.pkg',
  '.deb',
  '.rpm',
] as const;
// ─────────────────────────────────────────────────────────────────────────────
// Phase 7 — the AI control plane.
//
// The contract shape mirrors the server's decision order, because that order is the security
// property: a caller learns *which* gate refused it (model not allowed, access disabled, budget
// exhausted, gateway down) without ever learning about another tenant, a credential, or an
// internal address.
// ─────────────────────────────────────────────────────────────────────────────

export const AI_PROVIDER_STATUSES = ['active', 'disabled'] as const;
export const AI_PROVIDER_VALIDATION_STATUSES = ['never', 'ok', 'failed'] as const;
export const AI_MODEL_FEATURES = ['chat'] as const;
export const AI_BUDGET_PERIODS = ['daily', 'monthly'] as const;
export const AI_USAGE_STATUSES = ['success', 'provider_error', 'timeout', 'refused'] as const;
export const AI_ACTOR_TYPES = ['user', 'service_key'] as const;

export const aiProviderTypeSchema = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/u);
export const aiGatewayProviderSchema = z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/u);
export const aiModelAliasSchema = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/u);
export const aiCursorIdSchema = z.string().uuid();
/** A pointer to where a secret lives — never the secret. `env:OPENAI_API_KEY`. */
export const aiCredentialReferenceSchema = z.string().regex(/^env:[A-Z][A-Z0-9_]{2,63}$/u);
export const aiCurrencySchema = z.string().regex(/^[A-Z]{3}$/u);

export const createAiProviderRequestSchema = z
  .object({
    providerType: aiProviderTypeSchema,
    displayName: z.string().trim().min(1).max(120),
    gatewayProvider: aiGatewayProviderSchema,
    credentialReference: aiCredentialReferenceSchema,
  })
  .strict();

export const updateAiProviderRequestSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    credentialReference: aiCredentialReferenceSchema.optional(),
    status: z.enum(AI_PROVIDER_STATUSES).optional(),
  })
  .strict();

export const aiProviderSummarySchema = z
  .object({
    id: z.string().uuid(),
    providerType: aiProviderTypeSchema,
    displayName: z.string().max(120),
    gatewayProvider: aiGatewayProviderSchema,
    credentialReference: aiCredentialReferenceSchema,
    status: z.enum(AI_PROVIDER_STATUSES),
    lastValidationStatus: z.enum(AI_PROVIDER_VALIDATION_STATUSES),
    lastValidatedAt: z.string().datetime().nullable(),
    lastValidationDetail: z.string().max(300).nullable(),
    modelCount: z.number().int().min(0),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();

export type AiProviderSummary = z.infer<typeof aiProviderSummarySchema>;

export type CreateAiProviderRequest = z.infer<typeof createAiProviderRequestSchema>;
export type UpdateAiProviderRequest = z.infer<typeof updateAiProviderRequestSchema>;

export type AiProviderListResponse = z.infer<typeof aiProviderListResponseSchema>;

export const aiProviderListResponseSchema = z
  .object({
    providers: z.array(aiProviderSummarySchema),
    /**
     * Whether this deployment actually has a gateway configured.
     *
     * It is a platform fact, not a UI nicety: an administrator needs to know that "provider saved" does
     * not mean "a request can reach a provider" until `AI_GATEWAY_BASE_URL` and its master key exist.
     */
    gatewayConfigured: z.boolean(),
  })
  .strict();

export const aiProviderConnectionTestResponseSchema = z
  .object({
    ok: z.boolean(),
    status: z.enum(AI_PROVIDER_VALIDATION_STATUSES),
    checkedAt: z.string().datetime(),
    latencyMs: z.number().int().min(0).nullable(),
    detail: z.string().max(300),
  })
  .strict();

export type AiProviderConnectionTestResponse = z.infer<
  typeof aiProviderConnectionTestResponseSchema
>;

export const createAiModelRequestSchema = z
  .object({
    alias: aiModelAliasSchema,
    providerConfigId: z.string().uuid(),
    upstreamModel: z.string().trim().min(1).max(160),
    enabled: z.boolean().default(false),
    features: z.array(z.enum(AI_MODEL_FEATURES)).min(1).max(4).default(['chat']),
    maxOutputTokens: z.number().int().min(1).max(200000).nullable().default(null),
  })
  .strict();

export const updateAiModelRequestSchema = z
  .object({ enabled: z.boolean().optional(), alias: aiModelAliasSchema.optional() })
  .strict();

export const aiModelSummarySchema = z
  .object({
    id: z.string().uuid(),
    alias: aiModelAliasSchema,
    providerConfigId: z.string().uuid(),
    providerType: z.string().max(32),
    upstreamModel: z.string().max(160),
    enabled: z.boolean(),
    features: z.array(z.enum(AI_MODEL_FEATURES)).max(4),
    maxOutputTokens: z.number().int().min(1).max(200000).nullable(),
    /** The price in force for this model, or `null` when no rate has been configured. */
    currentPrice: z
      .object({
        priceId: z.string().uuid(),
        currency: aiCurrencySchema,
        inputPerMillionMinor: z.number().int().min(0),
        outputPerMillionMinor: z.number().int().min(0),
        minorUnitsPerMajor: z.number().int().min(1).max(10000),
        verified: z.boolean(),
        effectiveFrom: z.string().datetime(),
      })
      .strict()
      .nullable(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();

export type AiModelSummary = z.infer<typeof aiModelSummarySchema>;

export type CreateAiModelRequest = z.infer<typeof createAiModelRequestSchema>;
export type UpdateAiModelRequest = z.infer<typeof updateAiModelRequestSchema>;
export type CreateAiModelPriceRequest = z.infer<typeof createAiModelPriceRequestSchema>;

export type AiModelListResponse = z.infer<typeof aiModelListResponseSchema>;

export const aiModelListResponseSchema = z
  .object({ models: z.array(aiModelSummarySchema) })
  .strict();

export const createAiModelPriceRequestSchema = z
  .object({
    currency: aiCurrencySchema,
    inputPerMillionMinor: z.number().int().min(0).max(10_000_000_000),
    outputPerMillionMinor: z.number().int().min(0).max(10_000_000_000),
    minorUnitsPerMajor: z.number().int().min(1).max(10_000).default(100),
    verified: z.boolean().default(false),
  })
  .strict();

/** Upsert: one policy per workspace, so the request is a full description rather than a patch. */
export const upsertAiWorkspacePolicyRequestSchema = z
  .object({
    tenantId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    enabled: z.boolean(),
    allowedModelAliases: z.array(aiModelAliasSchema).max(50),
    defaultModelAlias: aiModelAliasSchema.nullable().default(null),
    requestsPerMinute: z.number().int().min(1).max(10000),
    maxOutputTokens: z.number().int().min(1).max(200000),
    budgetPeriod: z.enum(AI_BUDGET_PERIODS),
    budgetLimitMinor: z.number().int().min(1).nullable().default(null),
    budgetCurrency: aiCurrencySchema,
  })
  .strict();

export const aiWorkspacePolicySchema = z
  .object({
    id: z.string().uuid(),
    tenantId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    enabled: z.boolean(),
    allowedModelAliases: z.array(aiModelAliasSchema).max(50),
    defaultModelAlias: aiModelAliasSchema.nullable(),
    requestsPerMinute: z.number().int().min(1),
    maxOutputTokens: z.number().int().min(1),
    budgetPeriod: z.enum(AI_BUDGET_PERIODS),
    budgetLimitMinor: z.number().int().min(1).nullable(),
    budgetCurrency: aiCurrencySchema,
    updatedAt: z.string().datetime(),
  })
  .strict();

export type AiWorkspacePolicy = z.infer<typeof aiWorkspacePolicySchema>;

export type UpsertAiWorkspacePolicyRequest = z.infer<typeof upsertAiWorkspacePolicyRequestSchema>;

export type AiWorkspacePolicyListResponse = z.infer<typeof aiWorkspacePolicyListResponseSchema>;

export const aiWorkspacePolicyListResponseSchema = z
  .object({ policies: z.array(aiWorkspacePolicySchema) })
  .strict();

export const issueAiAccessKeyRequestSchema = z
  .object({
    tenantId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    expiresInDays: z.number().int().min(1).max(365).nullable().default(null),
  })
  .strict();

/** The only response that ever contains raw key material, and only once. */
export const issuedAiAccessKeyResponseSchema = z
  .object({
    id: z.string().uuid(),
    keyPrefix: z.string().max(32),
    tenantId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    expiresAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    secret: z.string().min(20).max(200),
    warning: z.literal('shown_once'),
  })
  .strict();

export type IssuedAiAccessKeyResponse = z.infer<typeof issuedAiAccessKeyResponseSchema>;

export const aiAccessKeySummarySchema = z
  .object({
    id: z.string().uuid(),
    keyPrefix: z.string().max(32),
    tenantId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    status: z.enum(['active', 'revoked']),
    expiresAt: z.string().datetime().nullable(),
    createdAt: z.string().datetime(),
    revokedAt: z.string().datetime().nullable(),
    lastUsedAt: z.string().datetime().nullable(),
  })
  .strict();

export type IssueAiAccessKeyRequest = z.infer<typeof issueAiAccessKeyRequestSchema>;

export type AiAccessKeySummary = z.infer<typeof aiAccessKeySummarySchema>;
export type AiAccessKeyListResponse = z.infer<typeof aiAccessKeyListResponseSchema>;

export const aiAccessKeyListResponseSchema = z
  .object({ keys: z.array(aiAccessKeySummarySchema) })
  .strict();

export const aiChatMessageSchema = z
  .object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string().max(32_000),
  })
  .strict();

/**
 * The one AI request a caller may send.
 *
 * `model` is an ALIAS from the platform catalogue — never an upstream provider model string, and never
 * a URL. `tenantId`, `workspaceId`, and any cost or budget figure are deliberately absent: they are
 * derived server-side from the authenticated identity, so a body cannot claim them.
 */
export const aiChatCompletionRequestSchema = z
  .object({
    model: aiModelAliasSchema,
    messages: z.array(aiChatMessageSchema).min(1).max(100),
    maxOutputTokens: z.number().int().min(1).max(200000).nullable().default(null),
    temperature: z.number().min(0).max(2).nullable().default(null),
  })
  .strict();

export type AiChatCompletionRequest = z.infer<typeof aiChatCompletionRequestSchema>;

/**
 * The HTTP body the completion route accepts.
 *
 * Identical to the request contract plus one optional field: the workspace a *session* caller selected.
 * It is optional because a service key already carries its workspace binding, and a session that names
 * none is refused rather than defaulted. Membership is verified server-side, so selecting a workspace is
 * a request, never an authorization.
 */
export const aiChatCompletionHttpRequestSchema = aiChatCompletionRequestSchema
  .extend({ workspaceId: z.string().uuid().optional() })
  .strict();

export type AiChatCompletionHttpRequest = z.infer<typeof aiChatCompletionHttpRequestSchema>;

export const aiChatCompletionResponseSchema = z
  .object({
    id: z.string().uuid(),
    model: aiModelAliasSchema,
    providerType: z.string().max(32),
    upstreamModel: z.string().max(160),
    content: z.string(),
    finishReason: z.string().max(64).nullable(),
    usage: z
      .object({
        promptTokens: z.number().int().min(0).nullable(),
        completionTokens: z.number().int().min(0).nullable(),
        totalTokens: z.number().int().min(0).nullable(),
      })
      .strict(),
    cost: z
      .object({
        amountMinor: z.number().int().min(0),
        currency: aiCurrencySchema,
        minorUnitsPerMajor: z.number().int().min(1).max(10000),
        source: z.enum(['platform_rate', 'provider_reported']),
      })
      .strict()
      .nullable(),
    latencyMs: z.number().int().min(0),
  })
  .strict();

export type AiChatCompletionResponse = z.infer<typeof aiChatCompletionResponseSchema>;

export const aiUsageEventSchema = z
  .object({
    id: z.string().uuid(),
    requestId: z.string().max(128),
    tenantId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    modelAlias: aiModelAliasSchema,
    providerType: z.string().max(32),
    upstreamModel: z.string().max(160),
    promptTokens: z.number().int().min(0).nullable(),
    completionTokens: z.number().int().min(0).nullable(),
    totalTokens: z.number().int().min(0).nullable(),
    latencyMs: z.number().int().min(0).nullable(),
    status: z.enum(AI_USAGE_STATUSES),
    errorCode: z.string().max(64).nullable(),
    costMinor: z.number().int().min(0).nullable(),
    costCurrency: aiCurrencySchema.nullable(),
    createdAt: z.string().datetime(),
  })
  .strict();

export type AiUsageEvent = z.infer<typeof aiUsageEventSchema>;
export type AiUsageListResponse = z.infer<typeof aiUsageListResponseSchema>;

export const aiUsageListResponseSchema = z
  .object({
    events: z.array(aiUsageEventSchema).max(200),
    periodConsumption: z
      .object({
        period: z.string().max(16),
        spentMinor: z.number().int().min(0),
        limitMinor: z.number().int().min(1).nullable(),
        currency: aiCurrencySchema,
        requests: z.number().int().min(0),
        unknownCostRequests: z.number().int().min(0),
      })
      .strict(),
  })
  .strict();

export const aiWorkspaceAccessResponseSchema = z
  .object({
    tenantId: z.string().uuid(),
    workspaceId: z.string().uuid(),
    enabled: z.boolean(),
    allowedModelAliases: z.array(aiModelAliasSchema).max(50),
    defaultModelAlias: aiModelAliasSchema.nullable(),
    requestsPerMinute: z.number().int().min(1),
    maxOutputTokens: z.number().int().min(1),
    budgetPeriod: z.enum(AI_BUDGET_PERIODS),
    budgetLimitMinor: z.number().int().min(1).nullable(),
    budgetCurrency: aiCurrencySchema,
  })
  .strict();

export type AiWorkspaceAccessResponse = z.infer<typeof aiWorkspaceAccessResponseSchema>;

export * from './billing';
