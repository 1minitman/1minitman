import { z } from '@hono/zod-openapi';
import {
  DeviceConfirmationRequiredSchema,
  SignedInSchema,
  WebSignedInSchema,
} from './member-signin';
import {
  DeviceDetailsSchema,
  DeviceIdSchema,
  IntegrityTokenSchema,
  SignupLocaleSchema,
} from './member-signup';

// Google and Apple sign-in (MOD-03-API-06a; plan §4.1 rows G1, AP1, S1, S2, OB4; rules 16, 18;
// GAP-MOD03-26 to -29, -64 to -66; TRX-157).

/**
 * `POST /v1/auth/oauth/google` and `/apple`. The platform is the `X-Client-Platform` header.
 * `nonce` is the raw value the app gave the provider (GAP-MOD03-27).
 */
export const OAuthSignInRequestSchema = z
  .object({
    id_token: z.string().min(1).max(8192),
    nonce: z.string().min(16).max(128),
    /** `sign_up` is S1·E "I'm new, join with …" (GAP-MOD03-26). */
    intent: z.enum(['sign_in', 'sign_up']),
    device_id: DeviceIdSchema,
    integrity_token: IntegrityTokenSchema.optional(),
    /** Needed for `sign_up`: the new account's language. */
    locale: SignupLocaleSchema.optional(),
    /**
     * Apple shares the name once, outside the id token (AP2). Each part is kept only when it is
     * 1 to 40 characters after trimming; otherwise C3 asks for it (TRX-131).
     */
    name: z
      .object({
        first: z.string().max(100).optional(),
        last: z.string().max(100).optional(),
      })
      .optional(),
    device: DeviceDetailsSchema.optional(),
  })
  .openapi('OAuthSignInRequest');
export type OAuthSignInRequest = z.infer<typeof OAuthSignInRequestSchema>;

/** How the member may prove the account at S2. */
export const LinkProofSchema = z.enum(['password', 'code']);

/**
 * S2: the provider's verified e-mail belongs to an account this identity is not linked to. Nothing
 * is linked until the member proves the account (rule 16, GAP-MOD03-65).
 */
export const LinkRequiredSchema = z
  .object({
    status: z.literal('link_required'),
    link_token: z.string(),
    link_token_expires_at: z.iso.datetime(),
    /** The account's address, masked. */
    email_hint: z.string(),
    /** `password` only when the account has one. */
    proofs: z.array(LinkProofSchema).min(1),
  })
  .openapi('OAuthLinkRequired');

/** S1·E: no account has this identity or its e-mail. Offer sign-up or e-mail. */
export const NotLinkedSchema = z
  .object({ status: z.literal('not_linked') })
  .openapi('OAuthNotLinked');

/** OB4: a sign-up whose identity already has an account signs that account in (rule 18). */
export const AccountExistsSchema = z
  .object({
    status: z.literal('account_exists'),
    session: z.union([SignedInSchema, WebSignedInSchema, DeviceConfirmationRequiredSchema]),
  })
  .openapi('OAuthAccountExists');

// Plain unions: in cookie mode (`X-Client-Mode: web`) `signed_in` comes without the refresh token
// (`MemberWebSignedIn`), so two members share that status.
export const OAuthSignInResponseSchema = z
  .union([
    SignedInSchema,
    WebSignedInSchema,
    DeviceConfirmationRequiredSchema,
    LinkRequiredSchema,
    NotLinkedSchema,
    AccountExistsSchema,
  ])
  .openapi('OAuthSignInResponse');
export type OAuthSignInResponse = z.infer<typeof OAuthSignInResponseSchema>;

/** The S2 link token (GAP-MOD03-29): 43 base64url characters, single use. */
export const LinkTokenSchema = z.string().min(1).max(128);

/** `POST /v1/auth/oauth/link/start` (GAP-MOD03-64): "Email me a code instead". */
export const OAuthLinkStartRequestSchema = z
  .object({ link_token: LinkTokenSchema })
  .openapi('OAuthLinkStartRequest');

/** `POST /v1/auth/oauth/link`: the account's password, or the code from `link/start`. */
export const OAuthLinkRequestSchema = z
  .union([
    z.object({ link_token: LinkTokenSchema, password: z.string().min(1).max(1024) }).strict(),
    z.object({ link_token: LinkTokenSchema, code: z.string().min(1).max(16) }).strict(),
  ])
  .openapi('OAuthLinkRequest');
export type OAuthLinkRequest = z.infer<typeof OAuthLinkRequestSchema>;

export const OAuthLinkResponseSchema = z
  .union([SignedInSchema, WebSignedInSchema, DeviceConfirmationRequiredSchema])
  .openapi('OAuthLinkResponse');
