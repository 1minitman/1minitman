import { z } from '@hono/zod-openapi';
import { TokenPairSchema, WebAccessTokenSchema } from './member-auth';

// Email sign-up, first part (MOD-03-API-03a: E1 and E2; MOD-03 plan §4.1, rules 2, 3, 6, 9 and
// 10). The same device fields are sent at sign-in (MOD-03-API-04) and by the Google and Apple
// verify calls (MOD-03-API-06a).

/**
 * The install identifier (GAP-MOD03-17): the app's install-scoped random UUID kept in secure
 * storage, or on the web a random id kept in `localStorage` (GAP-MOD03-42). Created once and
 * sent unchanged; the API stores only its SHA-256. 8 to 128 printable ASCII characters.
 */
export const DeviceIdSchema = z
  .string()
  .regex(/^[\x21-\x7e]{8,128}$/)
  .openapi({ description: 'Install identifier, 8 to 128 printable ASCII characters.' });

/**
 * What the client says about its device (TRX-182): the model and the system version, both
 * optional. Shown only, in the new-device notice N18 and the device list, and never used for a
 * decision: the API trims them, strips control and format characters and caps them (60 and 20
 * characters) before it stores them; longer input is refused here. The web app sends none.
 */
export const DeviceDetailsSchema = z
  .object({
    /** For example "Tecno Spark 10" or "iPhone 15". */
    model: z.string().max(100).optional(),
    /** For example "Android 13" or "iOS 18.2". */
    os_version: z.string().max(40).optional(),
  })
  .openapi('DeviceDetails');
export type DeviceDetails = z.infer<typeof DeviceDetailsSchema>;

/**
 * The Play Integrity (Android) or App Attest (iOS) token, or null where there is none (web).
 * Its nonce is the hex SHA-256 of `${device_id}|${email}`, the e-mail trimmed and lower-cased
 * (GAP-MOD03-51, interim until a server-issued nonce).
 */
export const IntegrityTokenSchema = z.string().min(1).max(8192).nullable();

/** The member's language for the code e-mail. */
export const SignupLocaleSchema = z.enum(['en', 'pcm', 'fr']);

/** An e-mail address as typed; the API trims and lower-cases it (rule 2). */
export const SignupEmailSchema = z.string().min(3).max(254);

/** `POST /v1/auth/email/start` (E1; resend from E2 is the same call). */
export const EmailStartRequestSchema = z
  .object({
    email: SignupEmailSchema,
    device_id: DeviceIdSchema,
    integrity_token: IntegrityTokenSchema.optional(),
    locale: SignupLocaleSchema,
  })
  .openapi('EmailStartRequest');
export type EmailStartRequest = z.infer<typeof EmailStartRequestSchema>;

/**
 * A code was sent. The answer is the same whether or not the address has an account
 * (GAP-MOD03-47): E2 learns that only after the code is checked.
 */
export const EmailStartResponseSchema = z
  .object({
    /** When another code may be asked for (`otp.resend_seconds`). */
    resend_at: z.iso.datetime(),
    /** When this code stops working (`otp.ttl_minutes`). */
    expires_at: z.iso.datetime(),
  })
  .openapi('EmailStartResponse');
export type EmailStartResponse = z.infer<typeof EmailStartResponseSchema>;

/**
 * `POST /v1/auth/email/verify` (E2). The integrity verdict is checked again here and stored on
 * the device row the account gets (rule 10); `locale` becomes the new account's language.
 */
export const EmailVerifyRequestSchema = z
  .object({
    email: SignupEmailSchema,
    code: z.string().min(1).max(16),
    device_id: DeviceIdSchema,
    integrity_token: IntegrityTokenSchema.optional(),
    locale: SignupLocaleSchema,
    device: DeviceDetailsSchema.optional(),
  })
  .openapi('EmailVerifyRequest');
export type EmailVerifyRequest = z.infer<typeof EmailVerifyRequestSchema>;

/**
 * The code was right. `onboarding`: a new account, or one whose set-up is unfinished, with an
 * onboarding session; resume at `onboarding_step` (rules 18 and 19). `account_exists`: the address
 * belongs to an account past onboarding; nothing is created and E2 shows "already registered"
 * (Sign in · Reset password; GAP-MOD03-47).
 */
export const EmailVerifyResponseSchema = z
  .discriminatedUnion('outcome', [
    z.object({
      outcome: z.literal('onboarding'),
      onboarding_step: z.number().int().min(1).max(10),
      // In cookie mode (`X-Client-Mode: web`) the refresh token is in the cookie, not here.
      tokens: z.union([TokenPairSchema, WebAccessTokenSchema]),
    }),
    z.object({ outcome: z.literal('account_exists') }),
  ])
  .openapi('EmailVerifyResponse');
export type EmailVerifyResponse = z.infer<typeof EmailVerifyResponseSchema>;

/** `X-Client-Platform` on the sign-up calls: the device row needs it (`devices.platform`). */
export const SignupHeadersSchema = z.object({
  'x-client-platform': z.enum(['ios', 'android', 'web']),
});
