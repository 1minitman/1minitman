import { z } from '@hono/zod-openapi';
import { cursorPage, directedListQuerySchema } from './pagination';
import { EnvironmentSchema } from './system';
import { boundedText } from './text';
import { WAITLIST_NOTIFY_LAUNCH_JOB, WaitlistNotifyLaunchParamsSchema } from './waitlist-jobs';

// Admin surface schemas (MOD-01). Field names follow the tables they come from.

export const ADMIN_STATUSES = ['invited', 'active', 'suspended', 'deactivated'] as const;
export const SCOPE_KINDS = ['global', 'country', 'city', 'queue', 'own'] as const;

export const AdminScopeSchema = z
  .object({
    kind: z.enum(SCOPE_KINDS),
    /** The country, city or queue; null for `global` and `own`. */
    value: z.string().nullable(),
  })
  .openapi('AdminScope');

export const ADMIN_SESSION_KINDS = ['signed_in', 'enrolment', 'recovery'] as const;

export const AdminOwnFactorSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(['totp', 'webauthn']),
    label: z.string(),
    confirmed_at: z.iso.datetime(),
    last_used_at: z.iso.datetime().nullable(),
  })
  .openapi('AdminOwnFactor');

export const AdminMeSchema = z
  .object({
    admin: z.object({
      id: z.string().uuid(),
      email: z.string(),
      full_name: z.string(),
      display_name: z.string(),
      status: z.enum(ADMIN_STATUSES),
      mfa_required: z.boolean(),
      /** While true the session may only change the password and sign out (MOD-01 rule 49). */
      password_change_required: z.boolean(),
      /**
       * Who sent the invite (`admin_users.invited_by`, GAP-MOD01-22 (a), TRX-120); null for an
       * admin made by a tool or whose inviter's row is gone.
       */
      invited_by: z.object({ id: z.uuid(), display_name: z.string() }).nullable(),
    }),
    roles: z.array(
      z.object({
        /** `admin_roles.id`: what a saved view is shared with (GAP-MOD01-71, TRX-478). */
        id: z.uuid(),
        key: z.string(),
        /** `admin_roles.name`: what the console shows instead of the key. */
        name: z.string(),
        scope: AdminScopeSchema,
        expires_at: z.string().datetime({ offset: true }).nullable(),
        is_break_glass: z.boolean(),
      }),
    ),
    /** Effective permissions now, with their flags and every scope they are held in. */
    permissions: z.array(
      z.object({
        key: z.string(),
        is_sensitive: z.boolean(),
        requires_reason: z.boolean(),
        requires_approval: z.boolean(),
        requires_reauth: z.boolean(),
        scopes: z.array(AdminScopeSchema),
      }),
    ),
    environment: EnvironmentSchema,
    /** The console's own limits, admin-managed in `remote_config` (rule 3); null when unset. */
    settings: z.object({
      password_min_length: z.number().int().nullable(),
      session_idle_minutes: z.number().int().nullable(),
      session_idle_warning_minutes: z.number().int().nullable(),
      reauth_window_minutes: z.number().int().nullable(),
      recovery_codes_low_water: z.number().int().nullable(),
      /**
       * P-1348 (GAP-MOD00-05): `admin.display_timezone`, the IANA time zone the console shows
       * dates in ([ADM A01]: `Africa/Lagos`); null when unset or not a zone the API knows, and
       * the console then keeps the browser's zone.
       */
      display_timezone: z.string().nullable(),
      /**
       * The password rules that are fixed in the API, not in `remote_config` (rule 17,
       * GAP-MOD01-27): the console reads them here so its checklist never repeats a constant.
       */
      password_max_length: z.number().int().positive(),
      /** A password containing this word, in any letter case, is refused. */
      password_banned_word: z.string(),
      /** The e-mail name is matched against the password only when it is at least this long. */
      password_email_name_match_min_length: z.number().int().positive(),
    }),
    /** This session (MOD-01-API-05): the console times its idle warning and lock from it. */
    session: z.object({
      id: z.uuid(),
      /** `enrolment`: an invite; `recovery`: a recovery code, until a new factor is confirmed. */
      kind: z.enum(ADMIN_SESSION_KINDS),
      idle_expires_at: z.iso.datetime(),
      expires_at: z.iso.datetime(),
      /** Step-up holds until then; null when no fresh factor check is in effect. */
      reauth_until: z.iso.datetime().nullable(),
      /**
       * Trusted-device enforcement (GAP-MOD01-59): this session must register a device first and
       * reaches nothing else (403 `device_required`). Always false while enforcement is off.
       */
      device_required: z.boolean(),
    }),
    /** What is left to set up (rule 16); all done for an active admin with a factor. */
    enrolment: z.object({
      password_set: z.boolean(),
      /** `admin_users.password_set_at`: when the current password was set; null when none is. */
      password_set_at: z.iso.datetime().nullable(),
      confirmed_factors: z.number().int().nonnegative(),
      must_add_factor: z.boolean(),
    }),
    /** Own confirmed factors, most recently used first. */
    factors: z.array(AdminOwnFactorSchema),
    recovery_codes_left: z.number().int().nonnegative(),
    /** False when this environment has no console origin: passkey steps answer 503. */
    passkeys_enabled: z.boolean(),
  })
  .openapi('AdminMe');

export type AdminMe = z.infer<typeof AdminMeSchema>;

// Sign-in (MOD-01-API-04b, [ADM A02]).

/** E-mail and password. The password is not checked against the rules here, only bounded. */
export const AdminPasswordSignInSchema = z
  .object({
    email: z.string().trim().toLowerCase().max(254),
    password: z.string().min(1).max(1024),
  })
  .openapi('AdminPasswordSignIn');
export type AdminPasswordSignIn = z.infer<typeof AdminPasswordSignInSchema>;

export const ADMIN_FACTOR_KINDS = ['totp', 'webauthn'] as const;

export const AdminSignInFactorSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(ADMIN_FACTOR_KINDS),
    label: z.string(),
  })
  .openapi('AdminSignInFactor');

/** The second step: the confirmed factors, most recently used first (the default). */
export const AdminSignInChallengeSchema = z
  .object({
    factors: z.array(AdminSignInFactorSchema).min(1),
    expires_at: z.iso.datetime(),
    /** False when this environment has no console origin: hide "Use your passkey". */
    passkeys_enabled: z.boolean(),
    /** True when the account has unused recovery codes: show "Use a recovery code". */
    recovery_codes_enabled: z.boolean(),
  })
  .openapi('AdminSignInChallenge');
export type AdminSignInChallenge = z.infer<typeof AdminSignInChallengeSchema>;

export const AdminTotpSignInSchema = z
  .object({
    factor_id: z.uuid(),
    code: z.string().trim().max(16),
  })
  .openapi('AdminTotpSignIn');

/**
 * WebAuthn JSON as the browser library gives it (`@simplewebauthn/browser`): base64url strings.
 * The server checks everything inside; this schema only bounds the shape and sizes.
 */
const b64url = (max: number) =>
  z
    .string()
    .max(max)
    .regex(/^[A-Za-z0-9_-]*$/);

export const AdminWebAuthnAssertionSchema = z
  .object({
    id: b64url(1366),
    rawId: b64url(1366),
    type: z.literal('public-key'),
    response: z.object({
      clientDataJSON: b64url(4096),
      authenticatorData: b64url(4096),
      signature: b64url(2048),
      userHandle: b64url(128).optional(),
    }),
    authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  })
  .openapi('AdminWebAuthnAssertion');
export type AdminWebAuthnAssertion = z.infer<typeof AdminWebAuthnAssertionSchema>;

export const AdminWebAuthnAttestationSchema = z
  .object({
    id: b64url(1366),
    rawId: b64url(1366),
    type: z.literal('public-key'),
    response: z.object({
      clientDataJSON: b64url(4096),
      attestationObject: b64url(16384),
      transports: z.array(z.string().max(32)).max(8).optional(),
      authenticatorData: b64url(16384).optional(),
      publicKey: b64url(4096).optional(),
      publicKeyAlgorithm: z.number().int().optional(),
    }),
    authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
  })
  .openapi('AdminWebAuthnAttestation');
export type AdminWebAuthnAttestation = z.infer<typeof AdminWebAuthnAttestationSchema>;

/** `PublicKeyCredentialRequestOptionsJSON` or `…CreationOptionsJSON`, for the browser library. */
export const AdminWebAuthnOptionsSchema = z
  .object({ challenge: z.string() })
  .catchall(z.unknown())
  .openapi('AdminWebAuthnOptions');

export const AdminPasskeyRegisterStartSchema = z
  .object({ label: z.string().trim().min(1).max(60) })
  .openapi('AdminPasskeyRegisterStart');

export const AdminMfaFactorSchema = z
  .object({ id: z.uuid(), kind: z.enum(ADMIN_FACTOR_KINDS), label: z.string() })
  .openapi('AdminMfaFactor');

export const AdminRecoverySignInSchema = z
  .object({ code: z.string().trim().max(32) })
  .openapi('AdminRecoverySignIn');

/** `POST /me/password`: rule 17 is checked by the server (length, words, breached, current). */
export const AdminPasswordSetSchema = z
  .object({ password: z.string().min(1).max(512) })
  .openapi('AdminPasswordSet');

export const AdminTotpStartSchema = z
  .object({ label: z.string().trim().min(1).max(60) })
  .openapi('AdminTotpStart');

/** The new secret, shown once: for the QR code and for typing in by hand. */
export const AdminTotpEnrolmentSchema = z
  .object({
    factor_id: z.uuid(),
    secret: z.string(),
    otpauth_uri: z.string(),
  })
  .openapi('AdminTotpEnrolment');

export const AdminTotpConfirmSchema = z
  .object({ factor_id: z.uuid(), code: z.string().trim().max(16) })
  .openapi('AdminTotpConfirm');

/** Ten codes, shown once; the previous unused batch no longer works (rule 15). */
export const AdminRecoveryCodesSchema = z
  .object({ codes: z.array(z.string()).length(10) })
  .openapi('AdminRecoveryCodes');

// Step-up, keep-alive and own sessions (MOD-01-API-05, [ADM A03]).

/** `POST /auth/step-up`: a TOTP code, or a passkey assertion for the step-up challenge. */
export const AdminStepUpSchema = z
  .union([
    z.object({ factor_id: z.uuid(), code: z.string().trim().max(16) }).strict(),
    z.object({ webauthn: AdminWebAuthnAssertionSchema }).strict(),
  ])
  .openapi('AdminStepUp');
export type AdminStepUp = z.infer<typeof AdminStepUpSchema>;

export const AdminStepUpResultSchema = z
  .object({ reauth_until: z.iso.datetime() })
  .openapi('AdminStepUpResult');

/** `POST /auth/keep-alive`: the moved idle expiry; the absolute end never moves (rule 18). */
export const AdminSessionTimesSchema = z
  .object({ idle_expires_at: z.iso.datetime(), expires_at: z.iso.datetime() })
  .openapi('AdminSessionTimes');

export const ADMIN_SESSION_STATES = ['live', 'idle', 'expired', 'revoked'] as const;

export const AdminOwnSessionSchema = z
  .object({
    id: z.uuid(),
    created_at: z.iso.datetime(),
    last_seen_at: z.iso.datetime(),
    idle_expires_at: z.iso.datetime(),
    expires_at: z.iso.datetime(),
    factor: z.object({ kind: z.enum(ADMIN_FACTOR_KINDS), label: z.string() }).nullable(),
    ip: z.string().nullable(),
    ip_country: z.string().nullable(),
    ip_city: z.string().nullable(),
    /** As the browser sent it (at most 512 characters); the console parses it. */
    user_agent: z.string().nullable(),
    status: z.enum(ADMIN_SESSION_STATES),
    revoke_reason: z.string().nullable(),
    is_current: z.boolean(),
  })
  .openapi('AdminOwnSession');

export const AdminOwnSessionListSchema = z
  .object({ items: z.array(AdminOwnSessionSchema) })
  .openapi('AdminOwnSessionList');

// Other admins' sessions (MOD-01-API-05b, rule 21, [ADM A03]).

export const AdminSessionSchema = AdminOwnSessionSchema.omit({ is_current: true })
  .extend({
    admin_id: z.uuid(),
    /** `admin_users.display_name` of the session's admin (GAP-MOD01-26 (a)). */
    admin_display_name: z.string(),
    /** The admin's e-mail masked, `j***@example.com` (GAP-MOD01-28); never the address itself. */
    admin_email_masked: z.string(),
  })
  .openapi('AdminSession');

export const AdminSessionPageSchema = cursorPage(AdminSessionSchema).openapi('AdminSessionPage');

/**
 * `GET /admin-sessions`: newest first; `live=true` keeps only sessions that can still be used.
 * `status` keeps the sessions in that one state now, the same value each row carries
 * (GAP-MOD01-26 (b)). Filters are joined with "and": `live=false&status=live` matches nothing.
 */
export const AdminSessionListQuerySchema = directedListQuerySchema(
  ['created_at:desc'],
  'created_at:desc',
).extend({
  admin_id: z.uuid().optional(),
  live: z.enum(['true', 'false']).optional(),
  status: z.enum(ADMIN_SESSION_STATES).optional(),
});

// The sign-in log (MOD-01-API-05d, [ADM A03]).

export const ADMIN_LOGIN_STEPS = ['password', 'mfa', 'invite'] as const;

export const AdminLoginAttemptSchema = z
  .object({
    /** A 64-bit number as decimal text: it does not fit a JSON number past 2^53. */
    id: z.string().regex(/^\d{1,19}$/),
    created_at: z.iso.datetime(),
    /** Null when the attempt named no known admin, or the admin has since been deleted. */
    admin_id: z.uuid().nullable(),
    /**
     * `admin_users.display_name` of that admin (GAP-MOD01-66, TRX-201); null whenever `admin_id`
     * is null.
     */
    admin_display_name: z.string().nullable(),
    step: z.enum(ADMIN_LOGIN_STEPS),
    success: z.boolean(),
    failure_reason: z.string().nullable(),
    ip: z.string().nullable(),
    ip_country: z.string().nullable(),
    ip_city: z.string().nullable(),
    user_agent: z.string().nullable(),
  })
  .openapi('AdminLoginAttempt');

export const AdminLoginAttemptPageSchema =
  cursorPage(AdminLoginAttemptSchema).openapi('AdminLoginAttemptPage');

/**
 * A network to search the sign-in log by: one IPv4 or IPv6 address, or a CIDR block
 * (`102.89.34.0/24`, `2001:db8::/48`). An address alone matches that address only.
 */
export const AdminLoginNetworkSchema = z
  .union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()])
  .openapi({ description: 'An IPv4 or IPv6 address, or a CIDR block such as 102.89.34.0/24.' });

/**
 * `GET /admin-login-attempts`: newest first. Filters (GAP-MOD01-64, TRX-201) are joined with
 * "and" and combine with the cursor: `from` inclusive and `to` exclusive, on `created_at`;
 * `network` keeps the attempts whose address lies in it. The cursor carries only the position,
 * so a cursor sent with other filters continues from that position through the new filters.
 */
export const AdminLoginAttemptListQuerySchema = directedListQuerySchema(
  ['created_at:desc'],
  'created_at:desc',
)
  .extend({
    success: z.enum(['true', 'false']).optional(),
    step: z.enum(ADMIN_LOGIN_STEPS).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    admin_id: z.uuid().optional(),
    network: AdminLoginNetworkSchema.optional(),
  })
  .refine((query) => !query.from || !query.to || Date.parse(query.to) > Date.parse(query.from), {
    path: ['to'],
    message: 'Must be after from',
  });

/** Rule 5: the reason is 5 to 2,000 characters and goes into `admin_audit_log.reason`. */
export const AdminReasonSchema = boundedText({ min: 5, max: 2000, multiline: true });

export const AdminSessionRevokeSchema = z
  .object({ reason: AdminReasonSchema })
  .openapi('AdminSessionRevoke');

export const AdminSessionRevokeAllSchema = z
  .object({ admin_id: z.uuid(), reason: AdminReasonSchema })
  .openapi('AdminSessionRevokeAll');

export const AdminSessionRevokeAllResultSchema = z
  .object({ revoked: z.number().int().nonnegative() })
  .openapi('AdminSessionRevokeAllResult');

// Approvals (MOD-01-API-06, [ADM A06]; rules 7 and 32–36).

export const ADMIN_APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'executed',
  'cancelled',
  'failed',
] as const;

/** Waiting for me · My requests · All (`approvals.read`). */
export const ADMIN_APPROVAL_TABS = ['waiting', 'mine', 'all'] as const;

/**
 * Rule 7: an action that needs four eyes does not run; the answer is 202 with the request
 * ([1MM-STD-13 §4.6], GAP-MOD01-11). Every approval-gated route answers with this.
 */
export const AdminApprovalAcceptedSchema = z
  .object({
    approval_id: z.uuid(),
    status: z.literal('pending'),
    expires_at: z.iso.datetime(),
  })
  .openapi('AdminApprovalAccepted');

/**
 * What a request holds: the fields of the target the change touches, as they were when it was
 * asked (`before`) and as the change sets them (`after`). Approval refuses with 409
 * `approval_target_changed` when the target's fields no longer equal `before` (rule 34).
 */
export const AdminApprovalPayloadSchema = z
  .object({
    before: z.record(z.string(), z.unknown()),
    after: z.record(z.string(), z.unknown()),
  })
  .openapi('AdminApprovalPayload');

export const AdminApprovalSchema = z
  .object({
    id: z.uuid(),
    permission_key: z.string(),
    action: z.string(),
    target_type: z.string(),
    target_id: z.string().nullable(),
    payload: AdminApprovalPayloadSchema,
    reason: z.string(),
    requested_by: z.uuid(),
    requested_at: z.iso.datetime(),
    status: z.enum(ADMIN_APPROVAL_STATUSES),
    decided_by: z.uuid().nullable(),
    decided_at: z.iso.datetime().nullable(),
    decision_note: z.string().nullable(),
    executed_at: z.iso.datetime().nullable(),
    /** The problem code of the last failed execution (`status = 'failed'`). */
    execution_error: z.string().nullable(),
    expires_at: z.iso.datetime(),
    /** The named approver (GAP-MOD01-10 (b)); null when any eligible admin may decide. */
    approver_id: z.uuid().nullable(),
  })
  .openapi('AdminApproval');

export const AdminApprovalPageSchema = cursorPage(AdminApprovalSchema).openapi('AdminApprovalPage');

/**
 * Why the reader cannot approve a request (GAP-MOD01-44), in the order approval checks:
 * `requester` (rule 32); `not_eligible` (inactive, or the action bars them); `permission` (not
 * held at all; `permission` names it); `scope` (held, but not for this target); `named_approver`
 * (another admin is named); `not_pending` (decided, past its expiry, or its requester
 * deactivated). Reject is for `pending` requests only: read `status` for it.
 */
export const ADMIN_APPROVAL_REFUSAL_REASONS = [
  'requester',
  'not_eligible',
  'permission',
  'scope',
  'named_approver',
  'not_pending',
] as const;
export const AdminApprovalRefusalSchema = z
  .object({
    reason: z.enum(ADMIN_APPROVAL_REFUSAL_REASONS),
    permission: z.string().nullable(),
  })
  .openapi('AdminApprovalRefusal');

export const AdminApprovalDetailSchema = AdminApprovalSchema.extend({
  /** The touched fields of the target now; null when it is gone. The console diffs it. */
  current: z.record(z.string(), z.unknown()).nullable(),
  /** The audit rows that carry this approval's id, oldest first. */
  audit: z.array(
    z.object({
      id: z.string().regex(/^\d{1,19}$/),
      action: z.string(),
      admin_id: z.uuid().nullable(),
      created_at: z.iso.datetime(),
    }),
  ),
  /** True when the reader may approve it now (GAP-MOD01-44). */
  can_decide: z.boolean(),
  /** Why not, when `can_decide` is false; null when it is true. */
  refusal: AdminApprovalRefusalSchema.nullable(),
}).openapi('AdminApprovalDetail');

/**
 * `GET /approvals`. `tab=all` needs `approvals.read`. Sorts are `field:direction` (GAP-MOD01-45,
 * [ADM §1.4]); a bare field takes its first listed direction (`requested_at` newest first,
 * `expires_at` soonest first). Filters (GAP-MOD01-46) combine with the tab: `from` inclusive and
 * `to` exclusive, on `requested_at`.
 */
export const AdminApprovalListQuerySchema = directedListQuerySchema(
  ['requested_at:desc', 'requested_at:asc', 'expires_at:asc', 'expires_at:desc'],
  'requested_at:desc',
)
  .extend({
    tab: z.enum(ADMIN_APPROVAL_TABS).default('mine'),
    status: z.enum(ADMIN_APPROVAL_STATUSES).optional(),
    permission_key: z.string().min(1).max(100).optional(),
    requester_id: z.uuid().optional(),
    target_type: z.string().min(1).max(100).optional(),
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
  })
  .refine((query) => !query.from || !query.to || Date.parse(query.to) > Date.parse(query.from), {
    path: ['to'],
    message: 'Must be after from',
  });

/** `GET /approvals/count` (GAP-MOD01-48): only `waiting` for now. */
export const AdminApprovalCountQuerySchema = z.object({
  tab: z.enum(['waiting']).default('waiting'),
});

export const AdminApprovalCountSchema = z
  .object({ count: z.number().int().nonnegative() })
  .openapi('AdminApprovalCount');

/** Approve: the note is optional; the request's reason stands for the decision without one. */
export const AdminApprovalApproveSchema = z
  .object({ note: AdminReasonSchema.optional() })
  .openapi('AdminApprovalApprove');

/** Reject: a note of 5–2,000 characters. */
export const AdminApprovalRejectSchema = z
  .object({ note: AdminReasonSchema })
  .openapi('AdminApprovalReject');

// Roles, permissions and grants (MOD-01-API-07, [ADM A05]; rules 25–31). Every write is an
// approval request: the route answers 202 with `AdminApprovalAccepted` (rule 7).

const scopeKinds = ['global', 'country', 'city', 'queue', 'own'] as const;

export const AdminPermissionSchema = z
  .object({
    key: z.string(),
    domain: z.string(),
    description: z.string(),
    is_sensitive: z.boolean(),
    requires_reason: z.boolean(),
    requires_approval: z.boolean(),
    requires_reauth: z.boolean(),
    /** The scope kinds a grant of this permission may have; "Scopable" when more than global. */
    allowed_scopes: z.array(z.enum(scopeKinds)),
    /** Keys that must be in a role with this one; the console selects them (rule 4 of A05). */
    depends_on: z.array(z.string()),
  })
  .openapi('AdminPermission');

export const AdminPermissionListSchema = z
  .object({ items: z.array(AdminPermissionSchema) })
  .openapi('AdminPermissionList');

export const AdminRoleSchema = z
  .object({
    id: z.uuid(),
    key: z.string(),
    name: z.string(),
    description: z.string(),
    /** System roles are seeded and never edited, renamed or retired (rule 26). */
    is_system: z.boolean(),
    max_holders: z.number().int().positive().nullable(),
    permission_count: z.number().int().nonnegative(),
    /** Admins who hold the role now, once each; break-glass grants are not counted. */
    holders: z.number().int().nonnegative(),
    created_by: z.uuid().nullable(),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
    /** Set when retired; a retired role gives no permission (rule 31). */
    archived_at: z.iso.datetime().nullable(),
  })
  .openapi('AdminRole');

export const AdminRoleListSchema = z
  .object({ items: z.array(AdminRoleSchema) })
  .openapi('AdminRoleList');

export const AdminRoleDetailSchema = AdminRoleSchema.extend({
  permissions: z.array(
    z.object({
      key: z.string(),
      allowed_scopes: z.array(z.enum(scopeKinds)),
      /** Given by a scoped grant of the role; the others need a global grant (rule 29). */
      scopable: z.boolean(),
    }),
  ),
}).openapi('AdminRoleDetail');

export const AdminRoleMatrixSchema = z
  .object({
    permissions: z.array(z.string()),
    roles: z.array(
      z.object({
        id: z.uuid(),
        key: z.string(),
        name: z.string(),
        is_system: z.boolean(),
        archived_at: z.iso.datetime().nullable(),
        permissions: z.array(z.string()),
      }),
    ),
  })
  .openapi('AdminRoleMatrix');

export const ADMIN_GRANT_STATUSES = ['live', 'expired', 'revoked'] as const;

export const AdminGrantSchema = z
  .object({
    id: z.uuid(),
    admin_id: z.uuid(),
    role_id: z.uuid(),
    role_key: z.string(),
    scope_kind: z.enum(scopeKinds),
    scope_value: z.string().nullable(),
    granted_by: z.uuid().nullable(),
    granted_at: z.iso.datetime(),
    expires_at: z.iso.datetime().nullable(),
    revoked_at: z.iso.datetime().nullable(),
    revoked_by: z.uuid().nullable(),
    is_break_glass: z.boolean(),
    /** Expired grants stop working at `expires_at`, with no job (rule 30). */
    status: z.enum(ADMIN_GRANT_STATUSES),
  })
  .openapi('AdminGrant');

export const AdminGrantPageSchema = cursorPage(AdminGrantSchema).openapi('AdminGrantPage');

export const AdminGrantListQuerySchema = directedListQuerySchema(
  ['granted_at:desc'],
  'granted_at:desc',
).extend({
  admin_id: z.uuid().optional(),
  role_id: z.uuid().optional(),
  status: z.enum(ADMIN_GRANT_STATUSES).optional(),
});

export const AdminEffectivePermissionListSchema = z
  .object({
    items: z.array(
      z.object({
        permission_key: z.string(),
        scope_kind: z.enum(scopeKinds),
        scope_value: z.string().nullable(),
        role_key: z.string(),
      }),
    ),
  })
  .openapi('AdminEffectivePermissionList');

/** Every A05 write: a reason (5–2,000), and optionally the admin asked to approve it. */
const approvalRequest = {
  reason: AdminReasonSchema,
  approver_id: z.uuid().optional(),
};

const roleKey = z.string().regex(/^[a-z_]{3,40}$/);
const roleName = boundedText({ min: 2, max: 60 });
const roleDescription = boundedText({ min: 10, max: 500, multiline: true });
const maxHolders = z.number().int().min(1).max(32767);
const permissionKeys = z.array(z.string().min(1).max(100)).max(500);

export const AdminRoleCreateSchema = z
  .object({
    key: roleKey,
    name: roleName,
    description: roleDescription,
    max_holders: maxHolders.optional(),
    /** Every key's `depends_on` must be in the list too; nothing is added for you. */
    permissions: permissionKeys,
    ...approvalRequest,
  })
  .openapi('AdminRoleCreate');

export const AdminRoleCloneSchema = z
  .object({
    key: roleKey,
    name: roleName,
    description: roleDescription,
    max_holders: maxHolders.optional(),
    ...approvalRequest,
  })
  .openapi('AdminRoleClone');

export const AdminRoleUpdateSchema = z
  .object({
    name: roleName.optional(),
    description: roleDescription.optional(),
    /** `null` removes the limit. */
    max_holders: maxHolders.nullable().optional(),
    ...approvalRequest,
  })
  .openapi('AdminRoleUpdate');

export const AdminRolePermissionsSchema = z
  .object({ permissions: permissionKeys, ...approvalRequest })
  .openapi('AdminRolePermissions');

/** Retire, restore and revoke: only the reason. */
export const AdminApprovalReasonSchema = z
  .object({ ...approvalRequest })
  .openapi('AdminApprovalReason');

export const AdminGrantCreateSchema = z
  .object({
    admin_id: z.uuid(),
    role_id: z.uuid(),
    /** `own` is refused (DEC-010); at least one permission of the role must allow the kind. */
    scope_kind: z.enum(['global', 'country', 'city', 'queue']),
    /** ISO country code, city id, or queue; absent exactly when `global`. */
    scope_value: z.string().min(1).max(100).optional(),
    expires_at: z.iso.datetime().optional(),
    ...approvalRequest,
  })
  .openapi('AdminGrantCreate');

export const AdminGrantExtendSchema = z
  .object({
    /** Later than the current expiry; shortening a grant is a revoke. */
    expires_at: z.iso.datetime(),
    ...approvalRequest,
  })
  .openapi('AdminGrantExtend');

/** `POST /me/sessions/revoke-others`: how many of the caller's other sessions were ended. */
export const AdminOwnSessionsRevokeOthersResultSchema = z
  .object({ revoked: z.number().int().nonnegative() })
  .openapi('AdminOwnSessionsRevokeOthersResult');

// The audit log (MOD-01-API-10, rules 39 and 40, [ADM A07]; parameters TRX-117).

export const AUDIT_ACTOR_KINDS = ['system', 'member', 'admin'] as const;
export const AUDIT_CHAIN_RESULTS = ['ok', 'broken', 'failed'] as const;
export const AUDIT_CHAIN_BREAK_CAUSES = ['chain_mismatch', 'null_chain_seq'] as const;
export const AUDIT_EXPORT_FORMATS = ['csv', 'jsonl'] as const;
export const ADMIN_EXPORT_STATUSES = ['queued', 'building', 'ready', 'expired', 'failed'] as const;

/** A 64-bit number as decimal text: it does not fit a JSON number past 2^53. */
const BigintTextSchema = z.string().regex(/^\d{1,19}$/);
/** A SHA-256 digest as 64 lower-case hex characters. */
const HashHexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const filterText = z.string().min(1).max(200);

/**
 * The filters of an audit search and of an audit export (TRX-117). Every value is an exact match
 * except `action`, a prefix of at least 2 characters (`member.`); `q` is a `request_id`.
 */
export const AuditFiltersSchema = z.object({
  admin_id: z.uuid().optional(),
  actor_kind: z.enum(AUDIT_ACTOR_KINDS).optional(),
  action: z.string().min(2).max(200).optional(),
  target_type: filterText.optional(),
  target_id: filterText.optional(),
  permission_key: filterText.optional(),
  approval_id: z.uuid().optional(),
  has_reason: z.enum(['true', 'false']).optional(),
  q: filterText.optional(),
});
export type AuditFilters = z.infer<typeof AuditFiltersSchema>;

/**
 * `GET /audit`: `from` and `to` are required and at most `admin.audit_query_max_days` apart
 * (rule 39); a wider range is a 422 `out_of_range` on `to`. Newest first unless
 * `sort=created_at:asc` ([ADM §1.4] `sort=<field>:<asc|desc>`).
 */
export const AuditListQuerySchema = directedListQuerySchema(
  ['created_at:desc', 'created_at:asc'],
  'created_at:desc',
)
  .extend({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) })
  .extend(AuditFiltersSchema.shape);

export const AuditEntrySchema = z
  .object({
    id: BigintTextSchema,
    created_at: z.iso.datetime(),
    actor_kind: z.enum(AUDIT_ACTOR_KINDS),
    /** Null for a system or member actor; the console shows "System" or "Member". */
    admin_id: z.uuid().nullable(),
    admin_display_name: z.string().nullable(),
    session_id: z.uuid().nullable(),
    permission_key: z.string().nullable(),
    action: z.string(),
    target_type: z.string(),
    target_id: z.string().nullable(),
    reason: z.string().nullable(),
    approval_id: z.uuid().nullable(),
    ip: z.string().nullable(),
    user_agent: z.string().nullable(),
    request_id: z.string().nullable(),
  })
  .openapi('AuditEntry');

export const AuditEntryPageSchema = cursorPage(AuditEntrySchema).openapi('AuditEntryPage');

/**
 * `GET /roles/{role_id}/history` ([ADM A05] "History (audit rows for this role)"; TRX-183): the
 * role's own rows (`admin_role`), the rows of its grants (`admin_user_role`) and the executed
 * `grant.create` rows that gave it (`admin_user`, `after.role_id`). Served under `roles.read`, not
 * `audit.read`, so a row carries no session, IP, user agent or request id, the grantee comes as a
 * display name, and `before` and `after` keep only the role and grant fields.
 */
export const AdminRoleHistoryQuerySchema = directedListQuerySchema(
  ['created_at:desc', 'created_at:asc'],
  'created_at:desc',
);

export const ROLE_HISTORY_TARGET_TYPES = ['admin_role', 'admin_user_role', 'admin_user'] as const;

export const AdminRoleHistoryEntrySchema = z
  .object({
    id: BigintTextSchema,
    created_at: z.iso.datetime(),
    actor_kind: z.enum(AUDIT_ACTOR_KINDS),
    admin_id: z.uuid().nullable(),
    admin_display_name: z.string().nullable(),
    action: z.string(),
    target_type: z.enum(ROLE_HISTORY_TARGET_TYPES),
    target_id: z.string().nullable(),
    /** The admin a grant row is about; null on the role's own rows. */
    grantee_id: z.uuid().nullable(),
    grantee_display_name: z.string().nullable(),
    reason: z.string().nullable(),
    approval_id: z.uuid().nullable(),
    /**
     * The display name of the admin who asked for `approval_id`, whatever its state (TRX-195);
     * null when the row has no approval. On an executed row the actor is the approver, so this
     * is how the row names who asked.
     */
    requester_display_name: z.string().nullable(),
    /**
     * The display name of the admin who approved `approval_id` (TRX-195, GAP-MOD01-60): set
     * while the request is `approved`, `executed` or `failed`; null when the row has no approval
     * or it is pending, rejected, expired or cancelled. A name only, as the actor's.
     */
    approver_display_name: z.string().nullable(),
    /**
     * A `role.clone` row's source role (`after.source_role_id`) by name (TRX-195); null on every
     * other row, and when that role no longer exists.
     */
    source_role_name: z.string().nullable(),
    before: z.record(z.string(), z.unknown()).nullable(),
    after: z.record(z.string(), z.unknown()).nullable(),
  })
  .openapi('AdminRoleHistoryEntry');

export const AdminRoleHistoryPageSchema = cursorPage(AdminRoleHistoryEntrySchema).openapi(
  'AdminRoleHistoryPage',
);

/**
 * Where a row stands in the chain (TRX-117 (5) as amended by TRX-119), read from the latest
 * finished nightly run (`run_by` null; a manual run covers 7 days at most): `broken` when that run
 * is broken at or before the row's `chain_seq`; else `verified` when the row's `chain_seq` is at
 * or below the run's `last_chain_seq`; otherwise `unchecked`. No time comparison is made.
 */
export const AuditRowChainSchema = z
  .object({
    status: z.enum(['verified', 'broken', 'unchecked']),
    run_id: z.uuid().nullable(),
    checked_at: z.iso.datetime().nullable(),
  })
  .openapi('AuditRowChain');

export const AuditEntryDetailSchema = AuditEntrySchema.extend({
  /** Changed fields only; personal fields arrive already masked (rule 37). */
  before: z.record(z.string(), z.unknown()).nullable(),
  after: z.record(z.string(), z.unknown()).nullable(),
  chain_seq: BigintTextSchema.nullable(),
  prev_hash: HashHexSchema.nullable(),
  row_hash: HashHexSchema.nullable(),
  chain: AuditRowChainSchema,
}).openapi('AuditEntryDetail');

export const AuditChainRunSchema = z
  .object({
    id: z.uuid(),
    started_at: z.iso.datetime(),
    /** Null while the run is still going; `result` is null then too. */
    finished_at: z.iso.datetime().nullable(),
    range_from: z.iso.datetime(),
    range_to: z.iso.datetime(),
    rows_checked: z.number().int().nonnegative().nullable(),
    result: z.enum(AUDIT_CHAIN_RESULTS).nullable(),
    first_bad_chain_seq: BigintTextSchema.nullable(),
    first_bad_created_at: z.iso.datetime().nullable(),
    /** The highest `chain_seq` the run checked (TRX-119); null before its first row. */
    last_chain_seq: BigintTextSchema.nullable(),
    /**
     * Why a broken run is broken (TRX-119): `chain_mismatch`, a row failing its link or hash (at
     * `first_bad_chain_seq`), or `null_chain_seq`, rows written around the chain trigger. Null
     * unless `result` is `broken`.
     */
    break_cause: z.enum(AUDIT_CHAIN_BREAK_CAUSES).nullable(),
    /** Rows with no `chain_seq` when the run started; null for runs before this was counted. */
    null_chain_seq_rows: z.number().int().nonnegative().nullable(),
    /** Null for the nightly job; the admin who asked for a manual run otherwise. */
    run_by: z.uuid().nullable(),
    incident_id: z.uuid().nullable(),
  })
  .openapi('AuditChainRun');

/**
 * `GET /audit/chain-status`: the latest nightly run by start time (`run_by` null), and apart from
 * it the latest "Verify range now" run (TRX-181). A range check covers 7 days at most, so a clean
 * one never stands for the whole chain: it never takes the nightly run's place.
 */
export const AuditChainStatusSchema = z
  .object({
    /** The latest nightly run, running or finished; null before the first. */
    run: AuditChainRunSchema.nullable(),
    /** The latest range check (`run_by` set), running or finished; null before the first. */
    range_run: AuditChainRunSchema.nullable(),
  })
  .openapi('AuditChainStatus');

/**
 * "Verify range now" ([ADM A07], GAP-MOD01-39, TRX-181): a check of at most 7 days, as the CHECK
 * on `admin_audit_chain_runs` holds every run with `run_by`. The span is the schema's, so it is a
 * constant here and not a setting.
 */
export const AUDIT_VERIFY_RANGE_MAX_DAYS = 7;
/** The job a range check runs as. */
export const AUDIT_VERIFY_CHAIN_JOB = 'audit.verify_chain';

/** `POST /audit/chain-runs`: the range to check (other keys are dropped, as on every admin body). */
export const AuditChainRunRequestSchema = z
  .object({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
  })
  .openapi('AuditChainRunRequest');

/** The job's stored `job_run_requests.params`: the range and nothing else. */
export const AuditChainRunParamsSchema = AuditChainRunRequestSchema.strict();

export const AuditChainRunRequestedSchema = z
  .object({
    /** The `job_run_requests` row; the run itself shows in `GET /audit/chain-status`. */
    request_id: z.uuid(),
  })
  .openapi('AuditChainRunRequested');

/**
 * Jobs whose runs carry parameters (`job_run_requests.params`, TRX-181), with the one route that
 * files them. The Jobs page's run and retry refuse such a job, and the worker refuses a request
 * for it whose parameters do not parse. Every other job takes none.
 */
export const JOB_RUN_PARAMS: Readonly<
  Record<string, { schema: z.ZodType<Record<string, unknown>>; filedBy: string }>
> = {
  [AUDIT_VERIFY_CHAIN_JOB]: {
    schema: AuditChainRunParamsSchema,
    filedBy: 'POST /audit/chain-runs',
  },
  // MOD-15-API-08b (P-0645): the launch message, filed by its approval's executor only.
  [WAITLIST_NOTIFY_LAUNCH_JOB]: {
    schema: WaitlistNotifyLaunchParamsSchema,
    filedBy: 'POST /cms/waitlist/notify-launch (on approval)',
  },
};

/**
 * `POST /audit/exports` (rule 40): at most one year, CSV or JSONL. The file always carries
 * `chain_seq`, `prev_hash` and `row_hash`, so the chain re-verifies offline (no toggle, TRX-117).
 */
export const AuditExportRequestSchema = z
  .object({
    from: z.iso.datetime({ offset: true }),
    to: z.iso.datetime({ offset: true }),
    filters: AuditFiltersSchema.strict().default({}),
    format: z.enum(AUDIT_EXPORT_FORMATS),
    reason: AdminReasonSchema,
  })
  .openapi('AuditExportRequest');

/** The permission matrix export ([ADM A05], GAP-MOD01-42, TRX-184): CSV only. */
export const ROLE_MATRIX_EXPORT_FORMATS = ['csv'] as const;

export const RoleMatrixExportRequestSchema = z
  .object({
    format: z.enum(ROLE_MATRIX_EXPORT_FORMATS),
    reason: AdminReasonSchema,
  })
  .openapi('RoleMatrixExportRequest');

export const AdminExportSchema = z
  .object({
    id: z.uuid(),
    module: z.string(),
    kind: z.string(),
    format: z.string(),
    status: z.enum(ADMIN_EXPORT_STATUSES),
    filters: z.record(z.string(), z.unknown()),
    created_at: z.iso.datetime(),
    /**
     * Set when the file is ready; the file lasts `admin.export_link_valid_hours`, a link to it
     * `admin.export_link_ttl_minutes` at most (P-1043 (TRX-819)).
     */
    expires_at: z.iso.datetime().nullable(),
    /** Set when ready (MOD-01-WRK-02): rows in the file, and its size in bytes. */
    row_count: BigintTextSchema.nullable(),
    bytes: BigintTextSchema.nullable(),
    /** Why the build failed, a short code (`storage_not_configured`); null otherwise. */
    error: z.string().nullable(),
    download_count: z.number().int().nonnegative(),
    downloaded_at: z.iso.datetime().nullable(),
  })
  .openapi('AdminExport');

/**
 * `GET /exports` (GAP-MOD01-05 (d), TRX-118): the caller's own exports, newest first. Filters:
 * `status`, and `module` (the console page code, `A07`).
 */
export const AdminExportListQuerySchema = directedListQuerySchema(
  ['created_at:desc'],
  'created_at:desc',
).extend({
  status: z.enum(ADMIN_EXPORT_STATUSES).optional(),
  module: z
    .string()
    .regex(/^A[0-9]{2}$/)
    .optional(),
});

export const AdminExportPageSchema = cursorPage(AdminExportSchema).openapi('AdminExportPage');

/** A signed GET of the file; it ends with the file's own life (`expires_at`), never later. */
export const AdminExportLinkSchema = z
  .object({ url: z.url(), expires_at: z.iso.datetime() })
  .openapi('AdminExportLink');

// Sign-in alerts (MOD-01-API-09 (a), rules 22 and 23, [ADM A03], TRX-121).

export const ADMIN_ALERT_RULES = [
  'new_network',
  'new_country',
  'impossible_travel',
  'repeated_failures',
  'spray',
  'offhours_super_admin',
  'passkey_anomaly',
  'new_trusted_device',
] as const;

export const ADMIN_ALERT_STATUSES = ['open', 'expected', 'not_me', 'network_blocked'] as const;

/** The answers built now; `network_blocked` comes with the IP lists (MOD-17). */
export const ADMIN_ALERT_ANSWERS = ['expected', 'not_me'] as const;

export const AdminSecurityAlertSchema = z
  .object({
    id: z.uuid(),
    rule: z.enum(ADMIN_ALERT_RULES),
    /** Null for `spray`, which concerns a network, not one admin. */
    admin_id: z.uuid().nullable(),
    ip: z.string().nullable(),
    /** The network the rule compared: an IPv4 /24 or IPv6 /48 by default (`admin.alerts.prefix`). */
    ip_prefix: z.string().nullable(),
    country: z.string().nullable(),
    city: z.string().nullable(),
    /** What the rule saw: counts, the window, the session it fired on. Never a secret. */
    evidence: z.record(z.string(), z.unknown()),
    status: z.enum(ADMIN_ALERT_STATUSES),
    responded_by: z.uuid().nullable(),
    responded_at: z.iso.datetime().nullable(),
    /** The incident "This wasn't me" opened. */
    incident_id: z.uuid().nullable(),
    created_at: z.iso.datetime(),
  })
  .openapi('AdminSecurityAlert');

export const AdminSecurityAlertPageSchema =
  cursorPage(AdminSecurityAlertSchema).openapi('AdminSecurityAlertPage');

/** `GET /security-alerts`: newest first (`created_at:desc`); filters are joined with "and". */
export const AdminSecurityAlertListQuerySchema = directedListQuerySchema(
  ['created_at:desc'],
  'created_at:desc',
).extend({
  admin_id: z.uuid().optional(),
  status: z.enum(ADMIN_ALERT_STATUSES).optional(),
  rule: z.enum(ADMIN_ALERT_RULES).optional(),
});

/**
 * `POST /security-alerts/{alert_id}/respond`. The reason is required on another admin's alert,
 * for either answer (rule 5, TRX-121), and ignored on your own.
 */
export const AdminSecurityAlertRespondSchema = z
  .object({ answer: z.enum(ADMIN_ALERT_ANSWERS), reason: AdminReasonSchema.optional() })
  .openapi('AdminSecurityAlertRespond');
// Admin user management (MOD-01-API-08, rules 41–45 and 48, [ADM A08]; TRX-120).

const fullName = boundedText({ min: 2, max: 120 });
const displayName = boundedText({ min: 2, max: 40 });

/** An initial role of an invite: the A05 grant rules apply (scope, holders, second super admin). */
export const AdminInviteRoleSchema = z
  .object({
    role_id: z.uuid(),
    scope_kind: z.enum(['global', 'country', 'city', 'queue']),
    scope_value: z.string().min(1).max(100).optional(),
    expires_at: z.iso.datetime().optional(),
  })
  .openapi('AdminInviteRole');

export const AdminInviteSchema = z
  .object({
    /** On a staff domain (`admin.allowed_email_domains`, exact; rule 45); stored lower case. */
    email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
    full_name: fullName,
    /** What members see in support chat. */
    display_name: displayName,
    roles: z.array(AdminInviteRoleSchema).min(1),
    ...approvalRequest,
  })
  .openapi('AdminInvite');

export const AdminUpdateSchema = z
  .object({
    full_name: fullName.optional(),
    display_name: displayName.optional(),
    ...approvalRequest,
  })
  .refine((body) => body.full_name !== undefined || body.display_name !== undefined, {
    message: 'change at least one name',
    path: ['full_name'],
  })
  .openapi('AdminUpdate');

export const AdminDeactivateSchema = z
  .object({
    /** An active admin who takes the leaver's work; absent: it goes back to its queues. */
    reassign_to: z.uuid().optional(),
    ...approvalRequest,
  })
  .openapi('AdminDeactivate');

export const ADMIN_LIST_SORTS = ['created_at:desc', 'display_name:asc'] as const;

/**
 * `GET /admins`. Sorts `field:direction` ([ADM §1.4]); last sign-in and status are not sorts
 * (TRX-120): the status filter and `inactive_days` cover them. `q` is an exact e-mail when it holds
 * `@`, otherwise the start of either name.
 */
export const AdminUserListQuerySchema = directedListQuerySchema(
  ADMIN_LIST_SORTS,
  'created_at:desc',
).extend({
  status: z.enum(ADMIN_STATUSES).optional(),
  role: z
    .string()
    .regex(/^[a-z_]{3,40}$/)
    .optional(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  mfa_gap: z.enum(['true', 'false']).optional(),
  /** No audit row in this many days. */
  inactive_days: z.enum(['30', '60', '90']).optional(),
  q: z.string().trim().min(1).max(254).optional(),
});

export const AdminUserRoleChipSchema = z.object({
  key: z.string(),
  name: z.string(),
  scope_kind: z.string(),
  scope_value: z.string().nullable(),
  expires_at: z.iso.datetime().nullable(),
  is_break_glass: z.boolean(),
});

export const AdminUserSchema = z
  .object({
    id: z.uuid(),
    display_name: z.string(),
    full_name: z.string(),
    /** Masked as `j***@1minit.com` (GAP-MOD01-28) to a reader without `admins.manage`. */
    email: z.string(),
    status: z.enum(ADMIN_STATUSES),
    /** Live grants. */
    roles: z.array(AdminUserRoleChipSchema),
    /** Confirmed live factors; `gap` when the admin is in `v_admin_mfa_gaps`. */
    mfa: z.object({
      factors: z.number().int().nonnegative(),
      kinds: z.array(z.string()),
      gap: z.boolean(),
    }),
    last_login_at: z.iso.datetime().nullable(),
    /** The newest audit row of this admin. */
    last_activity_at: z.iso.datetime().nullable(),
    live_sessions: z.number().int().nonnegative(),
    invited_by: z.object({ id: z.uuid(), display_name: z.string() }).nullable(),
    invite_expires_at: z.iso.datetime().nullable(),
    created_at: z.iso.datetime(),
  })
  .openapi('AdminUser');

export const AdminUserPageSchema = cursorPage(AdminUserSchema).openapi('AdminUserPage');

/**
 * `GET /admins/{admin_id}`: the profile and security tabs. Roles, sessions and activity are the
 * lists `GET /grants`, `GET /admin-sessions` and `GET /audit` with `admin_id`. No secret.
 */
export const AdminUserDetailSchema = AdminUserSchema.extend({
  deactivated_at: z.iso.datetime().nullable(),
  recovery_codes_left: z.number().int().nonnegative(),
  lock: z.object({
    locked: z.boolean(),
    locked_until: z.iso.datetime().nullable(),
    failed_logins: z.number().int().nonnegative(),
    lock_reason: z.string().nullable(),
    lock_incident_id: z.uuid().nullable(),
    /** An early unlock needs a second admin while this is true (rule 44). */
    incident_open: z.boolean(),
  }),
  factors: z.array(
    z.object({
      id: z.uuid(),
      kind: z.string(),
      label: z.string(),
      created_at: z.iso.datetime(),
      last_used_at: z.iso.datetime().nullable(),
      revoked_at: z.iso.datetime().nullable(),
    }),
  ),
}).openapi('AdminUserDetail');

/** `POST /admins/{admin_id}/unlock` done at once (no open incident). */
export const AdminUnlockResultSchema = z
  .object({ unlocked: z.literal(true) })
  .openapi('AdminUnlockResult');

// Trusted devices (MOD-01-API-09 (b), [ADM A03]; TRX-122). A device is one of the admin's own
// confirmed passkeys; device certificates and enforcement wait (GAP-MOD01-34).

export const ADMIN_DEVICE_PLATFORMS = [
  'macos',
  'windows',
  'linux',
  'chromeos',
  'ios',
  'android',
  'other',
] as const;

/**
 * `pending`: waiting for approval; `active`: approved; `rejected`, `cancelled` (by its owner) and
 * `expired` (undecided in time): never active; `revoked`: was active.
 */
export const ADMIN_DEVICE_STATUSES = [
  'pending',
  'active',
  'rejected',
  'cancelled',
  'expired',
  'revoked',
] as const;

export const AdminDeviceSchema = z
  .object({
    id: z.uuid(),
    admin: z.object({ id: z.uuid(), display_name: z.string() }),
    label: z.string(),
    platform: z.enum(ADMIN_DEVICE_PLATFORMS),
    /** The passkey the device is (`admin_mfa_factors`); null only for a certificate device. */
    mfa_factor_id: z.uuid().nullable(),
    status: z.enum(ADMIN_DEVICE_STATUSES),
    registered_at: z.iso.datetime(),
    /** The address the registration was asked from. */
    registered_ip: z.string().nullable(),
    /** The last sign-in with the device's passkey since it was approved. */
    last_used_at: z.iso.datetime().nullable(),
    approval_id: z.uuid().nullable(),
    approved_by: z.uuid().nullable(),
    rejected_at: z.iso.datetime().nullable(),
    /** The rejecting admin's note, or `cancelled` / `expired`. */
    reject_reason: z.string().nullable(),
    revoked_at: z.iso.datetime().nullable(),
    revoked_by: z.uuid().nullable(),
  })
  .openapi('AdminDevice');

export const AdminDevicePageSchema = cursorPage(AdminDeviceSchema).openapi('AdminDevicePage');

/**
 * `GET /admin-devices`: newest first. Without `admins.manage` only the caller's own devices, and
 * `admin_id` of another admin is 403; with it, everyone's unless `admin_id` is given.
 */
export const AdminDeviceListQuerySchema = directedListQuerySchema(
  ['registered_at:desc'],
  'registered_at:desc',
).extend({
  admin_id: z.uuid().optional(),
  status: z.enum(ADMIN_DEVICE_STATUSES).optional(),
});

/** `POST /admin-devices`: one of your own confirmed passkeys. */
export const AdminDeviceRegisterSchema = z
  .object({
    mfa_factor_id: z.uuid(),
    label: boundedText({ min: 1, max: 60 }),
    platform: z.enum(ADMIN_DEVICE_PLATFORMS),
    reason: AdminReasonSchema,
  })
  .openapi('AdminDeviceRegister');

/** `POST /admin-devices/{device_id}/revoke`: done at once, no approval (TRX-026). */
export const AdminDeviceRevokeSchema = z
  .object({ reason: AdminReasonSchema })
  .openapi('AdminDeviceRevoke');
// Break-glass (MOD-01-API-09 (c), rule 24, [ADM A03g], TRX-123).

/** `POST /break-glass/close`: closing is never sent for approval; the reason is audited. */
export const AdminBreakGlassCloseSchema = z
  .object({ reason: AdminReasonSchema })
  .openapi('AdminBreakGlassClose');

export const AdminBreakGlassClosedSchema = z
  .object({
    /** The `is_break_glass` account, now suspended with a password change due. */
    admin_id: z.uuid(),
    /** The break-glass grant, now revoked. */
    grant_id: z.uuid(),
    /** The incident opened to review what the account did. */
    incident_id: z.uuid(),
    sessions_ended: z.number().int().nonnegative(),
  })
  .openapi('AdminBreakGlassClosed');
