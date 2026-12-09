import { z } from '@hono/zod-openapi';

// Member sign-in (MOD-03-API-04; plan §4.1 rows L1, L2, L3, reauth and PM6; rules 4, 8, 10, 11,
// 12, 25, 26; GAP-MOD03-41 to -46, -48).

/**
 * The install id (GAP-MOD03-17, -42): an opaque id the app keeps in secure storage, and the web
 * app in localStorage; the API keeps only its SHA-256. The same shape as `device_id` on sign-up
 * (MOD-03-API-03a); whichever lands second imports the other.
 */
export const SignInDeviceIdSchema = z
  .string()
  .regex(/^[\x21-\x7e]{8,128}$/, 'Expected 8 to 128 printable ASCII characters');

/** The ways a code can reach the member: e-mail always, a phone only once verified. */
export const CodeChannelSchema = z.enum(['email', 'sms', 'whatsapp', 'voice']);

/** A pending sign-in token (GAP-MOD03-41): 43 base64url characters, single use. */
export const PendingSignInTokenSchema = z.string().min(1).max(128);

/** `POST /v1/auth/password/login`. The platform is the `X-Client-Platform` header. */
export const PasswordLoginRequestSchema = z
  .object({
    email: z.string().min(3).max(254),
    password: z.string().min(1).max(1024),
    device_id: SignInDeviceIdSchema,
    /** Play Integrity / App Attest token; the web app sends none. */
    integrity_token: z.string().min(1).max(8192).nullable().optional(),
  })
  .openapi('PasswordLoginRequest');
export type PasswordLoginRequest = z.infer<typeof PasswordLoginRequestSchema>;

export const AccountStatusSchema = z.enum([
  'onboarding',
  'active',
  'restricted',
  'suspended',
  'banned',
  'deletion_pending',
]);

/**
 * Signed in: the token pair and the account's status (rule 26: `deletion_pending` shows AS5,
 * `suspended` and `banned` show H6; what such a session may do is set per route).
 */
export const SignedInSchema = z
  .object({
    status: z.literal('signed_in'),
    token_type: z.literal('Bearer'),
    access_token: z.string(),
    access_token_expires_at: z.iso.datetime(),
    refresh_token: z.string(),
    refresh_token_expires_at: z.iso.datetime(),
    account_status: AccountStatusSchema,
    /** Where unfinished set-up resumes (rule 19). */
    onboarding_step: z.number().int().min(1).max(10).nullable(),
    /** True when this sign-in confirmed a new device. */
    new_device: z.boolean(),
  })
  .openapi('MemberSignedIn');
export type SignedIn = z.infer<typeof SignedInSchema>;

/** Unseen device (rule 11): prove it with a code (L2 / L3) before a session is opened. */
export const DeviceConfirmationRequiredSchema = z
  .object({
    status: z.literal('device_confirmation_required'),
    pending_token: z.string(),
    pending_token_expires_at: z.iso.datetime(),
    channels: z.array(CodeChannelSchema).min(1),
  })
  .openapi('DeviceConfirmationRequired');

export const PasswordLoginResponseSchema = z
  .discriminatedUnion('status', [SignedInSchema, DeviceConfirmationRequiredSchema])
  .openapi('PasswordLoginResponse');
export type PasswordLoginResponse = z.infer<typeof PasswordLoginResponseSchema>;

/** `POST /v1/auth/device/start` (L2). */
export const DeviceStartRequestSchema = z
  .object({ pending_token: PendingSignInTokenSchema, channel: CodeChannelSchema })
  .openapi('DeviceStartRequest');

/** A code was sent: where (masked), and when another may be asked for. */
export const CodeSentSchema = z
  .object({
    destination_hint: z.string(),
    resend_at: z.iso.datetime(),
    expires_at: z.iso.datetime(),
  })
  .openapi('CodeSent');

/** `POST /v1/auth/device/verify` (L3). */
export const DeviceVerifyRequestSchema = z
  .object({ pending_token: PendingSignInTokenSchema, code: z.string().min(1).max(16) })
  .openapi('DeviceVerifyRequest');

/** `POST /v1/auth/reauth` (rule 25): the password, or the code from `reauth/start`. */
export const ReauthRequestSchema = z
  .union([
    z.object({ password: z.string().min(1).max(1024) }).strict(),
    z.object({ code: z.string().min(1).max(16) }).strict(),
  ])
  .openapi('ReauthRequest');
export type ReauthRequest = z.infer<typeof ReauthRequestSchema>;

/** `POST /v1/me/security/sign-ins/{id}/answer` (PM6). */
export const SignInAnswerRequestSchema = z
  .object({ answer: z.enum(['was_me', 'not_me']) })
  .openapi('SignInAnswerRequest');
