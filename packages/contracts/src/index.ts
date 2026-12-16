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
