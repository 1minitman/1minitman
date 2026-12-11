import { z } from '@hono/zod-openapi';
import { CodeSentSchema } from './member-signin';
import { DeviceDetailsSchema, DeviceIdSchema, IntegrityTokenSchema } from './member-signup';
import { E164Schema } from './primitives';

// Phone sign-in, P1 (MOD-03-API-07; GAP-MOD03-34 to -40; TRX-163).

/** `POST /v1/auth/phone/start`. The platform is the `X-Client-Platform` header. */
export const PhoneStartRequestSchema = z
  .object({
    e164: E164Schema,
    device_id: DeviceIdSchema,
    /** Play Integrity / App Attest token over SHA-256 of `{device_id}|{e164}`. */
    integrity_token: IntegrityTokenSchema.optional(),
  })
  .openapi('PhoneStartRequest');
export type PhoneStartRequest = z.infer<typeof PhoneStartRequestSchema>;

/**
 * The same answer for every number (GAP-MOD03-37): a code was sent if the number signs in.
 * `challenge_id` is what `verify` takes (GAP-MOD03-40).
 */
export const PhoneCodeSentSchema = CodeSentSchema.extend({ challenge_id: z.uuid() }).openapi(
  'PhoneCodeSent',
);

/** `POST /v1/auth/phone/verify`. */
export const PhoneVerifyRequestSchema = z
  .object({
    challenge_id: z.uuid(),
    code: z.string().min(1).max(16),
    device_id: DeviceIdSchema,
    /** Over SHA-256 of `{device_id}|{challenge_id}`. */
    integrity_token: IntegrityTokenSchema.optional(),
    device: DeviceDetailsSchema.optional(),
  })
  .openapi('PhoneVerifyRequest');
export type PhoneVerifyRequest = z.infer<typeof PhoneVerifyRequestSchema>;
