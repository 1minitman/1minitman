import { z } from '@hono/zod-openapi';
import { DeviceDetailsSchema, DeviceIdSchema, IntegrityTokenSchema } from './member-signup';

// Member sign-in (MOD-03-API-04; plan §4.1 rows L1, L2, L3, reauth and PM6; rules 4, 8, 10, 11,
// 12, 25, 26; GAP-MOD03-41 to -46, -48).

/** The ways a code can reach the member: e-mail always, a phone only once verified. */
export const CodeChannelSchema = z.enum(['email', 'sms', 'whatsapp', 'voice']);

/** A pending sign-in token (GAP-MOD03-41): 43 base64url characters, single use. */
export const PendingSignInTokenSchema = z.string().min(1).max(128);

/** `POST /v1/auth/password/login`. The platform is the `X-Client-Platform` header. */
export const PasswordLoginRequestSchema = z
  .object({
    email: z.string().min(3).max(254),
    password: z.string().min(1).max(1024),
    device_id: DeviceIdSchema,
    /** Play Integrity / App Attest token; the web app sends none. */
    integrity_token: IntegrityTokenSchema.optional(),
    device: DeviceDetailsSchema.optional(),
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

/**
 * The web app's answer in cookie mode (`X-Client-Mode: web`, MOD-03-API-09, TRX-145): the same,
 * without the refresh token, which is set in the HttpOnly cookie on the API host.
 */
export const WebSignedInSchema = SignedInSchema.omit({ refresh_token: true }).openapi(
  'MemberWebSignedIn',
);
export type WebSignedIn = z.infer<typeof WebSignedInSchema>;

/** L3's answer: the token pair, or in cookie mode the access token only. */
export const SignedInResponseSchema = z
  .union([SignedInSchema, WebSignedInSchema])
  .openapi('MemberSignedInResponse');

/**
 * The device a code just confirmed (TRX-197), for L4's notice: its model as the phone named it
 * (`devices.model`) and its last city (`devices.last_city`, city-level, IP-derived). Either is null
 * when unknown. Shown to the member who just proved the code; never used to decide.
 */
export const ConfirmedDeviceSchema = z
  .object({ name: z.string().nullable(), city: z.string().nullable() })
  .openapi('ConfirmedDevice');

/**
 * `POST /v1/auth/device/verify` (L3): signed in on the confirmed device, and that device. Each
 * branch lists the signed-in fields itself (not by reference), so every field of the answer it
 * replaces stays visible to the contract checks.
 */
export const ConfirmedSignedInSchema = z
  .object({ ...SignedInSchema.shape, device: ConfirmedDeviceSchema })
  .openapi('MemberConfirmedSignedIn');
export const WebConfirmedSignedInSchema = z
  .object({ ...WebSignedInSchema.shape, device: ConfirmedDeviceSchema })
  .openapi('MemberWebConfirmedSignedIn');
export const DeviceVerifyResponseSchema = z
  .union([ConfirmedSignedInSchema, WebConfirmedSignedInSchema])
  .openapi('DeviceVerifyResponse');
export type DeviceVerifyResponse = z.infer<typeof DeviceVerifyResponseSchema>;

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
  .union([SignedInSchema, WebSignedInSchema, DeviceConfirmationRequiredSchema])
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
