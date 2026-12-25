import {
  CodeSentSchema,
  PasswordLoginResponseSchema,
  SignedInResponseSchema,
  type TokenPair,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { parseResponse } from '../api';
import { clientError, type AppError } from '../errors';
import { signInDevice } from './device';
import { unsignedApi } from './session';

/**
 * E-mail and password sign-in on the phone (MOD-03-MOB-06; boards L1, L1·E, X1, L2, L3, L4): the
 * three calls before a session exists, and the rules the screens share. A token pair goes to the
 * session client (`session.begin`, MOD-03-MOB-01), which knows the member before any call is
 * signed. Refusals arrive as `AppError` (`invalid_credentials`, `locked` with `until`,
 * `code_wrong` with `triesLeft`), as the API's problem documents say.
 */

export type CodeChannel = 'email' | 'sms' | 'whatsapp' | 'voice';

/** Signed in: the pair for the session, and whether this sign-in confirmed a new device (L4). */
export interface SignedInResult {
  kind: 'signed_in';
  pair: TokenPair;
  newDevice: boolean;
}

/** An unseen device (rule 11): L2 picks where the code goes, L3 takes it. */
export interface ConfirmDevice {
  kind: 'confirm_device';
  pendingToken: string;
  pendingExpiresAt: string;
  channels: CodeChannel[];
}

export type LoginResult = SignedInResult | ConfirmDevice;

/** Where a code went (masked), when another may be asked for, and when it stops working. */
export type CodeSent = z.infer<typeof CodeSentSchema>;

/** The three calls, over any client with the member surface's `POST` (tests pass their own). */
export interface SignInCalls {
  login: (email: string, password: string) => Promise<LoginResult>;
  startDevice: (pendingToken: string, channel: CodeChannel) => Promise<CodeSent>;
  verifyDevice: (pendingToken: string, code: string) => Promise<SignedInResult>;
}

/** A signed-in answer as the session takes it (L1, L3, and P1's code, MOD-03-MOB-07). */
export const signedInFrom = (data: {
  access_token: string;
  access_token_expires_at: string;
  refresh_token_expires_at: string;
  new_device: boolean;
  refresh_token?: string;
}): SignedInResult => {
  // The phone uses bearer tokens; an answer without the refresh token is the web's cookie mode.
  if (!data.refresh_token) throw clientError('bad_response');
  return {
    kind: 'signed_in',
    pair: {
      token_type: 'Bearer',
      access_token: data.access_token,
      access_token_expires_at: data.access_token_expires_at,
      refresh_token: data.refresh_token,
      refresh_token_expires_at: data.refresh_token_expires_at,
    } as TokenPair,
    newDevice: data.new_device,
  };
};

type Post = (path: string, init: { body: unknown }) => Promise<{ data?: unknown }>;

export const createSignInCalls = (post: Post, device = signInDevice): SignInCalls => ({
  login: async (email, password) => {
    const { data } = await post('/v1/auth/password/login', {
      body: { email: email.trim(), password, ...(await device()) },
    });
    const answer = parseResponse(PasswordLoginResponseSchema, data);
    if (answer.status === 'device_confirmation_required') {
      return {
        kind: 'confirm_device',
        pendingToken: answer.pending_token,
        pendingExpiresAt: answer.pending_token_expires_at,
        channels: answer.channels,
      };
    }
    return signedInFrom(answer);
  },
  startDevice: async (pendingToken, channel) => {
    const { data } = await post('/v1/auth/device/start', {
      body: { pending_token: pendingToken, channel },
    });
    return parseResponse(CodeSentSchema, data);
  },
  verifyDevice: async (pendingToken, code) => {
    const { data } = await post('/v1/auth/device/verify', {
      body: { pending_token: pendingToken, code },
    });
    return signedInFrom(parseResponse(SignedInResponseSchema, data));
  },
});

/** The app's calls, on the unsigned member client (no member token yet; `unsignedApi`, MOB-01). */
export const signInCalls = createSignInCalls((path, init) =>
  (unsignedApi.POST as unknown as Post)(path, init),
);

/** L2 lists the channels the API offers, in the board's order (text, WhatsApp, e-mail, voice). */
const ORDER: readonly CodeChannel[] = ['sms', 'whatsapp', 'email', 'voice'];
export const channelsInOrder = (channels: readonly CodeChannel[]) =>
  ORDER.filter((channel) => channels.includes(channel));

/** Whole minutes from `now` until `iso`, at least 1: a pause or a code never shows "0". */
export const minutesUntil = (iso: string, now: number) =>
  Math.max(1, Math.ceil((new Date(iso).getTime() - now) / 60_000));

/** "14:59" from milliseconds left; never below "0:00". */
export const clock = (ms: number) => {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};

/**
 * A sign-in that can no longer finish (P-1028 (TRX-804) M5): a spent or expired pending or link
 * token answers 401 `unauthenticated`. It starts again at L1 (or P1 for a phone sign-in), which
 * also offers Google and Apple again. An expired code (410 `code_expired`) is not one: the token
 * still lives, so the member stays and asks for a new code under the resend cooldown
 * (coordinator, 25 Dec 2026).
 */
export const signInTokenEnded = (error: AppError) => error.reason === 'unauthenticated';

/** A code is six digits (L3); spaces and dashes a person pastes are dropped. */
export const cleanCode = (typed: string) => typed.replace(/[\s-]/g, '').slice(0, 6);
export const isCompleteCode = (code: string) => /^\d{6}$/.test(code);
