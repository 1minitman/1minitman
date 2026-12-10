import { z } from '@hono/zod-openapi';

// Member tokens (MOD-03-API-02, rules 13 and 14, [TR §8.1], 1MM-ADR-0007).

/** `POST /v1/auth/refresh`: the refresh token issued last (43 base64url characters). */
export const RefreshTokenRequestSchema = z
  .object({
    refresh_token: z.string().min(1).max(128),
  })
  .openapi('RefreshTokenRequest');
export type RefreshTokenRequest = z.infer<typeof RefreshTokenRequestSchema>;

/**
 * A token pair. The access token is a 15-minute EdDSA JWT sent as `Authorization: Bearer`; the
 * refresh token is used once, then replaced by the one in the answer. Keep the refresh token in
 * the device's secure store and send one refresh at a time: a used refresh token sent again ends
 * the session (`token_reuse`).
 */
export const TokenPairSchema = z
  .object({
    token_type: z.literal('Bearer'),
    access_token: z.string(),
    access_token_expires_at: z.iso.datetime(),
    refresh_token: z.string(),
    refresh_token_expires_at: z.iso.datetime(),
  })
  .openapi('TokenPair');
export type TokenPair = z.infer<typeof TokenPairSchema>;
