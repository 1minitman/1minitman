import {
  MeSchema,
  MemberSettingsSchema,
  SignInMethodsSchema,
  type MemberSettingsUpdate,
  type SignInMethod,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from './api';
import type { SignedClient } from './auth/security';

/**
 * D17 Settings on the phone (MOD-03-MOB-08b): the member, their settings and their sign-in
 * methods, and a partial settings update. Refusals arrive as `AppError`.
 */

export type Me = z.infer<typeof MeSchema>;
export type MemberSettings = z.infer<typeof MemberSettingsSchema>;
export type { SignInMethod };

export const ME_KEY = ['me'] as const;

/**
 * How long `/v1/me` counts as fresh without an event or an edit (P-1101): the answer the session
 * read at start-up is used by every screen that mounts then, instead of each asking again. Every
 * edit and every badge event still invalidates it at once.
 */
export const FRESH_ME_MS = 30_000;
export const SETTINGS_KEY = ['me', 'settings'] as const;
export const SIGN_IN_METHODS_KEY = ['me', 'sign-in-methods'] as const;

export interface SettingsCalls {
  me: () => Promise<Me>;
  settings: () => Promise<MemberSettings>;
  update: (change: MemberSettingsUpdate) => Promise<MemberSettings>;
  signInMethods: () => Promise<SignInMethod[]>;
}

export const createSettingsCalls = (client: SignedClient): SettingsCalls => ({
  me: async () => parseResponse(MeSchema, (await client.GET('/v1/me')).data),
  settings: async () =>
    parseResponse(MemberSettingsSchema, (await client.GET('/v1/me/settings')).data),
  update: async (change) =>
    parseResponse(
      MemberSettingsSchema,
      (await client.PUT('/v1/me/settings', { body: change })).data,
    ),
  signInMethods: async () =>
    parseResponse(SignInMethodsSchema, (await client.GET('/v1/me/sign-in-methods')).data).methods,
});

/** The app's calls, on the signed member client. */
export const settingsCalls = createSettingsCalls(api as unknown as SignedClient);

/** D17's "Google & Apple" value: which providers are linked, or null when neither is. */
export const linkedProviders = (
  methods: readonly SignInMethod[],
): 'google' | 'apple' | 'both' | null => {
  const google = methods.some((method) => method.method === 'google');
  const apple = methods.some((method) => method.method === 'apple');
  if (google && apple) return 'both';
  return google ? 'google' : apple ? 'apple' : null;
};

/** D17's phone row: the verified phone's masked digits, or null when there is none. */
export const phoneHint = (methods: readonly SignInMethod[]): string | null =>
  methods.find((method) => method.method === 'phone')?.phone_hint ?? null;
