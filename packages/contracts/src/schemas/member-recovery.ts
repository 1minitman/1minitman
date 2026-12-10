import { z } from '@hono/zod-openapi';

// Password reset, R1-R4 (MOD-03-API-05; rules 4, 5, 12; GAP-MOD03-23, TRX-143). The answers never
// say whether an address has an account (rule 4).

// Rule 2: trimmed and lower-cased before it is checked.
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));

export const PasswordResetStartSchema = z.object({ email }).openapi('PasswordResetStart');

/** The same answer for every address: when another code may be asked for, and this one's end. */
export const PasswordResetStartedSchema = z
  .object({ resend_at: z.iso.datetime(), expires_at: z.iso.datetime() })
  .openapi('PasswordResetStarted');

export const PasswordResetVerifySchema = z
  .object({ email, code: z.string().min(1).max(12) })
  .openapi('PasswordResetVerify');

/** A single-use token for `complete`, valid as long as a code (`otp.ttl_minutes`). */
export const PasswordResetTokenSchema = z
  .object({ reset_token: z.string(), reset_token_expires_at: z.iso.datetime() })
  .openapi('PasswordResetToken');

/**
 * The new password. There is no "keep my other devices": a reset ends every session (TRX-143 D;
 * §4.1's `sign_out_others` is removed).
 */
export const PasswordResetCompleteSchema = z
  .object({ reset_token: z.string().min(1).max(128), new_password: z.string().min(1).max(1024) })
  .strict()
  .openapi('PasswordResetComplete');
