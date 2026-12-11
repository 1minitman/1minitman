import {
  E164_PATTERN,
  PasswordResetStartedSchema,
  PasswordResetTokenSchema,
  PhoneCodeSentSchema,
  SignedInResponseSchema,
  TokenPairSchema,
  type TokenPair,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { parseResponse } from '../api';
import type { AppError } from '../errors';
import { deviceId, signInDevice } from './device';
import { unsignedApi } from './session';
import { signedInFrom, type SignedInResult } from './sign-in';

/**
 * The password reset (R1–R4) and phone sign-in (P1) calls on the phone (MOD-03-MOB-07), before a
 * session exists. A reset ends every other session and signs this phone in, so `complete`
 * answers a token pair for `session.begin`. Phone sign-in's code is checked on L3 like the
 * new-device code; production refuses it with `feature_disabled` (GAP-MOD03-77).
 */

/** When another reset code may be asked for, and when this one stops working. */
export type ResetStarted = z.infer<typeof PasswordResetStartedSchema>;

/** The single-use token `complete` takes. */
export interface ResetToken {
  token: string;
  expiresAt: string;
}

/** Where the phone code went (masked), its timing, and the challenge `verify` takes. */
export type PhoneCodeSent = z.infer<typeof PhoneCodeSentSchema>;

export interface RecoveryCalls {
  startReset: (email: string) => Promise<ResetStarted>;
  verifyReset: (email: string, code: string) => Promise<ResetToken>;
  completeReset: (token: string, password: string) => Promise<TokenPair>;
  startPhone: (e164: string) => Promise<PhoneCodeSent>;
  verifyPhone: (challengeId: string, code: string) => Promise<SignedInResult>;
}

type Post = (path: string, init: { body: unknown }) => Promise<{ data?: unknown }>;

export const createRecoveryCalls = (
  post: Post,
  device = signInDevice,
  install = deviceId,
): RecoveryCalls => ({
  startReset: async (email) => {
    const { data } = await post('/v1/auth/password/reset/start', {
      body: { email: email.trim() },
    });
    return parseResponse(PasswordResetStartedSchema, data);
  },
  verifyReset: async (email, code) => {
    const { data } = await post('/v1/auth/password/reset/verify', {
      body: { email: email.trim(), code },
    });
    const answer = parseResponse(PasswordResetTokenSchema, data);
    return { token: answer.reset_token, expiresAt: answer.reset_token_expires_at };
  },
  completeReset: async (token, password) => {
    const { data } = await post('/v1/auth/password/reset/complete', {
      body: { reset_token: token, new_password: password },
    });
    // The phone uses bearer tokens: an answer without the refresh token does not parse.
    return parseResponse(TokenPairSchema, data);
  },
  startPhone: async (e164) => {
    const { data } = await post('/v1/auth/phone/start', {
      body: { e164, device_id: await install() },
    });
    return parseResponse(PhoneCodeSentSchema, data);
  },
  verifyPhone: async (challengeId, code) => {
    const { data } = await post('/v1/auth/phone/verify', {
      body: { challenge_id: challengeId, code, ...(await device()) },
    });
    return signedInFrom(parseResponse(SignedInResponseSchema, data));
  },
});

/** The app's calls, on the unsigned member client (no member token yet; `unsignedApi`, MOB-01). */
export const recoveryCalls = createRecoveryCalls((path, init) =>
  (unsignedApi.POST as unknown as Post)(path, init),
);

/**
 * A typed number in the form the API takes: spaces, dashes, dots and brackets go, and the result
 * must be E.164 (`+` and the country code). Null when it is not.
 */
export const toE164 = (typed: string): string | null => {
  const compact = typed.replace(/[\s\-().]/g, '');
  return E164_PATTERN.test(compact) ? compact : null;
};

/** The field a refused new password is reported on: `reset/complete` says `password` (the shared
 * check's path), the password change `new_password`; either is R3's field. */
const NEW_PASSWORD_PATHS: ReadonlySet<string> = new Set(['password', 'new_password']);

/**
 * Why R3's password was refused, from the API's field error on the password: the breached list,
 * the minimum length (whose number the app does not know yet), or something else.
 */
export const newPasswordRefusal = (error: AppError): 'breached' | 'too_short' | 'other' => {
  if (error.reason !== 'validation') return 'other';
  const code = error.fields.find((field) => NEW_PASSWORD_PATHS.has(field.path))?.code;
  return code === 'breached' || code === 'too_short' ? code : 'other';
};

/** A spent or expired reset token: `complete` answers 401, and the reset starts again at R1. */
export const resetTokenEnded = (error: AppError) => error.reason === 'unauthenticated';
