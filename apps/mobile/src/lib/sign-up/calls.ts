import {
  EmailStartResponseSchema,
  EmailVerifyResponseSchema,
  OnboardingStepResponseSchema,
  TokenPairSchema,
  type EmailVerifyResponse,
  type TokenPair,
} from '@1minitman/contracts';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';
import { useSignUpStore } from '@/stores/sign-up';
import { api, parseResponse } from '../api';
import { appInfo } from '../app-info';
import { FALLBACK_ROUTE, routeFor } from '../auth/guards';
import { signInDevice } from '../auth/device';
import { lifetimeMinutes } from './rules';

/**
 * The calls of the e-mail sign-up screens (MOD-03-MOB-03), each one merged route of MOD-03's
 * API: `email/start` (E1, Resend), `email/verify` (E2), `PATCH /v1/me/onboarding` (E3, E5) and
 * `PUT /v1/me/nickname` (E4). Every failure arrives as an `AppError` from the API client.
 */

/** The sign-up calls name the platform (`devices.platform`); the member app is iOS or Android. */
const signupHeaders = () => {
  const platform = appInfo.platform;
  if (!platform) throw new Error('Sign-up runs on iOS or Android only');
  return { 'x-client-platform': platform } as const;
};

const locale = () => usePreferencesStore.getState().locale;

/** E1 and Resend: sends a code and keeps what E2 needs. */
export const sendCode = async (email: string, now: () => number = Date.now): Promise<void> => {
  const { device_id } = await signInDevice();
  const { data } = await api.POST('/v1/auth/email/start', {
    params: { header: signupHeaders() },
    body: { email: email.trim(), device_id, locale: locale() },
  });
  const sent = parseResponse(EmailStartResponseSchema, data);
  useSignUpStore.getState().setSent({
    email: email.trim(),
    resendAt: sent.resend_at,
    expiresAt: sent.expires_at,
    minutes: lifetimeMinutes(sent.expires_at, now()),
  });
};

/**
 * E2: checks the code. The whole device result is spread in (`device_id` and, when the phone says
 * anything, `device`), as `email/verify` takes both; `email/start` above takes the id only.
 */
export const verifyCode = async (email: string, code: string): Promise<EmailVerifyResponse> => {
  const device = await signInDevice();
  const { data } = await api.POST('/v1/auth/email/verify', {
    params: { header: signupHeaders() },
    body: { email, code, ...device, locale: locale() },
  });
  return parseResponse(EmailVerifyResponseSchema, data);
};

/** The app sends no `X-Client-Mode`, so the answer carries the whole pair (TRX-145). */
export const tokenPairOf = (tokens: unknown): TokenPair => parseResponse(TokenPairSchema, tokens);

type OnboardingStep =
  | { step: 'name'; first_name: string; last_name: string | null }
  | { step: 'password'; password: string };

/** E3 and E5: saves the step; the member's `onboarding_step` becomes the API's answer. */
export const saveStep = async (body: OnboardingStep): Promise<number> => {
  const { data } = await api.PATCH('/v1/me/onboarding', { body });
  const next = parseResponse(OnboardingStepResponseSchema, data).onboarding_step;
  const { member, setMember } = useSessionStore.getState();
  if (member) setMember({ ...member, onboarding_step: next });
  return next;
};

/** E4: sets the nickname (204). */
export const saveNickname = async (nickname: string): Promise<void> => {
  await api.PUT('/v1/me/nickname', { body: { nickname } });
};

/**
 * The screen for an onboarding step, or the entry route's fallback while that step's screen is
 * not built yet (C1–C6 are MOD-03-MOB-05's; GAP-MOD03-91).
 */
export const routeForStep = (step: number): string =>
  routeFor({ area: 'onboarding', step }) ?? FALLBACK_ROUTE;
