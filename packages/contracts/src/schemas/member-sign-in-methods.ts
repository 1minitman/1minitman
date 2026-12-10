import { z } from '@hono/zod-openapi';

// A member's sign-in methods (MOD-03-API-06b; plan §4.1 D17 row, rule 17; GAP-MOD03-30,
// GAP-MOD03-67 to -74; TRX-162).

/**
 * GAP-MOD03-67: a password, a live Google or Apple identity, or a verified, sign-in-enabled phone
 * that is not released and has no SIM swap. The e-mail address is not a method: its codes serve
 * sign-up, reset and the new-device step only.
 */
export const SignInMethodKindSchema = z
  .enum(['password', 'google', 'apple', 'phone'])
  .openapi('SignInMethodKind');
export type SignInMethodKind = z.infer<typeof SignInMethodKindSchema>;

export const SignInMethodSchema = z
  .object({
    method: SignInMethodKindSchema,
    /** When the password was set, the identity linked or the phone verified. */
    added_at: z.iso.datetime(),
    /** Providers only: when the identity last signed the member in. */
    last_used_at: z.iso.datetime().optional(),
    /** Providers only, when the provider shared an e-mail: masked, `a•••@example.com`. */
    email_hint: z.string().optional(),
    /** Phone only: the last four digits, `•••• 1234`. */
    phone_hint: z.string().optional(),
    /** False when it is the member's only method (rule 17). */
    removable: z.boolean(),
  })
  .openapi('SignInMethod');
export type SignInMethod = z.infer<typeof SignInMethodSchema>;

/** `GET /v1/me/sign-in-methods` (GAP-MOD03-68). */
export const SignInMethodsSchema = z
  .object({ methods: z.array(SignInMethodSchema) })
  .openapi('SignInMethods');
export type SignInMethods = z.infer<typeof SignInMethodsSchema>;

/**
 * `POST /v1/me/sign-in-methods` (GAP-MOD03-69): link Google or Apple with a fresh id token and the
 * raw nonce the app gave the provider, or set a first password on an account that has none. A
 * phone is added by its own flows, never here.
 */
export const AddSignInMethodRequestSchema = z
  .union([
    z
      .object({
        method: z.enum(['google', 'apple']),
        id_token: z.string().min(1).max(8192),
        nonce: z.string().min(16).max(128),
      })
      .strict(),
    z
      .object({
        method: z.literal('password'),
        password: z.string().min(1).max(1024),
      })
      .strict(),
  ])
  .openapi('AddSignInMethodRequest');
export type AddSignInMethodRequest = z.infer<typeof AddSignInMethodRequestSchema>;
