import { z } from '@hono/zod-openapi';

// A member's push tokens (MOD-11-API-02; NT1, C7; MOD-11 rules 11, 12; TRX-175;
// GAP-MOD11-57 to -61).

/**
 * Expo's two documented push token forms (GAP-MOD11-57): `ExponentPushToken[…]` and
 * `ExpoPushToken[…]`. From the vendor's documentation, not the spec, like GAP-MOD11-11.
 */
export const EXPO_PUSH_TOKEN_PATTERN = /^Expo(nent)?PushToken\[[A-Za-z0-9_-]{1,200}\]$/;

/** The platforms a push token is registered for: there is no web push (GAP-MOD11-57). */
export const PUSH_TOKEN_PLATFORMS = ['ios', 'android'] as const;
export type PushTokenPlatform = (typeof PUSH_TOKEN_PLATFORMS)[number];

/**
 * `push_tokens.os_permission` [SQL]. A `denied` token is kept, so NT1 can say "Off in phone
 * settings", and never sent to; `provisional` is iOS quiet delivery and is sent to (GAP-MOD11-59).
 */
export const PUSH_OS_PERMISSIONS = ['granted', 'denied', 'provisional'] as const;
export type PushOsPermission = (typeof PUSH_OS_PERMISSIONS)[number];

const PushTokenValueSchema = z.string().regex(EXPO_PUSH_TOKEN_PATTERN).openapi({
  description: 'An Expo push token (`ExponentPushToken[…]` or `ExpoPushToken[…]`).',
  example: 'ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]',
});

export const RegisterPushTokenSchema = z
  .object({
    token: PushTokenValueSchema,
    platform: z.enum(PUSH_TOKEN_PLATFORMS),
    os_permission: z.enum(PUSH_OS_PERMISSIONS),
  })
  .strict()
  .openapi('RegisterPushToken');
export type RegisterPushToken = z.infer<typeof RegisterPushTokenSchema>;

export const ForgetPushTokenSchema = z
  .object({ token: PushTokenValueSchema })
  .strict()
  .openapi('ForgetPushToken');
export type ForgetPushToken = z.infer<typeof ForgetPushTokenSchema>;

/** The token's row as the member's app needs it; the token itself is not echoed back. */
export const PushTokenSchema = z
  .object({
    id: z.string().uuid(),
    platform: z.enum(PUSH_TOKEN_PLATFORMS),
    os_permission: z.enum(PUSH_OS_PERMISSIONS),
    is_active: z.boolean(),
    created_at: z.string().datetime({ offset: true }),
  })
  .openapi('PushToken');
export type PushToken = z.infer<typeof PushTokenSchema>;
