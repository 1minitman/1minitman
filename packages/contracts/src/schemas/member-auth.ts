import { z } from '@hono/zod-openapi';

// Member tokens (MOD-03-API-02, rules 13 and 14, [TR §8.1], 1MM-ADR-0007).

/** `POST /v1/auth/refresh`: the refresh token issued last (43 base64url characters). */
/**
 * The app sends its refresh token in the body. The web app in cookie mode (`X-Client-Mode: web`)
 * leaves it out and the API reads it from its HttpOnly cookie (MOD-03-API-09, TRX-145).
 */
export const RefreshTokenRequestSchema = z
  .object({
    refresh_token: z.string().min(1).max(128).optional(),
  })
  // Strict, so a misnamed field is a validation problem rather than a missing token.
  .strict()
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

/**
 * The web app's answer in cookie mode (`X-Client-Mode: web`, MOD-03-API-09, TRX-020, TRX-145):
 * the access token only. The refresh token is set in an HttpOnly, Secure, SameSite=Strict cookie
 * on the API host that script cannot read.
 */
export const WebAccessTokenSchema = z
  .object({
    token_type: z.literal('Bearer'),
    access_token: z.string(),
    access_token_expires_at: z.iso.datetime(),
    refresh_token_expires_at: z.iso.datetime(),
  })
  .openapi('WebAccessToken');
export type WebAccessToken = z.infer<typeof WebAccessTokenSchema>;

/** `X-Client-Mode`: `web` asks for the cookie session; left out, tokens travel in the body. */
export const ClientModeHeadersSchema = z.object({ 'x-client-mode': z.literal('web').optional() });
