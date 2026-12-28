import { MeSchema, MemberSessionListSchema, type MemberSessionSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { api, parseResponse } from '../api';
import { isAppError } from '../errors';
import type { MessageKey } from '@1minitman/i18n';
import { timeAgo } from '../relative-time';

/**
 * Password and security on the phone (MOD-03-MOB-08; boards PM5, PM6, PM7): the signed-in calls
 * behind the device list, the password change and the "Was this you?" answer. Refusals arrive as
 * `AppError`, as everywhere else.
 */

/** One live session as PM5 lists it. */
export type MemberSession = z.infer<typeof MemberSessionSchema>;

/** The query keys PM5 reads and PM7 refreshes after signing others out. */
export const SESSIONS_KEY = ['me', 'sessions'] as const;
export const EMAIL_KEY = ['me', 'email'] as const;

/** "Was this you?" (PM6): `not_me` ends every session and retires the password (rule 12). */
export type SignInAnswer = 'was_me' | 'not_me';

/** What PM5's sign-in rows show of the account. */
export interface AccountEmail {
  email: string;
  verified: boolean;
}

type Call = (
  path: string,
  init?: {
    params?: { path?: Record<string, string>; header?: Record<string, string> };
    body?: unknown;
  },
) => Promise<{ data?: unknown }>;

/** The member surface's verbs, as `api` has them (tests pass their own). */
export interface SignedClient {
  GET: Call;
  PUT: Call;
  POST: Call;
  DELETE: Call;
}

export interface SecurityCalls {
  email: () => Promise<AccountEmail>;
  sessions: () => Promise<MemberSession[]>;
  endSession: (id: string) => Promise<void>;
  endOtherSessions: () => Promise<void>;
  changePassword: (current: string, next: string, signOutOthers: boolean) => Promise<void>;
  answerSignIn: (id: string, answer: SignInAnswer) => Promise<void>;
}

export const createSecurityCalls = (client: SignedClient): SecurityCalls => {
  const putPassword = (current: string, next: string, signOutOthers: boolean) =>
    client.PUT('/v1/me/password', {
      body: { current_password: current, new_password: next, sign_out_others: signOutOthers },
    });
  return {
    email: async () => {
      const { data } = await client.GET('/v1/me');
      const me = parseResponse(MeSchema, data);
      return { email: me.email, verified: me.email_verified_at !== null };
    },
    sessions: async () => {
      const { data } = await client.GET('/v1/me/sessions');
      return parseResponse(MemberSessionListSchema, data).items;
    },
    endSession: async (id) => {
      await client.DELETE('/v1/me/sessions/{id}', { params: { path: { id } } });
    },
    endOtherSessions: async () => {
      await client.POST('/v1/auth/logout-others');
    },
    // M+ (PM7): outside the re-auth window the API answers `reauth_required`. The member has just
    // typed the current password, so it re-authenticates with it once and the change is tried
    // again; any other refusal, or a second one, is the screen's.
    changePassword: async (current, next, signOutOthers) => {
      try {
        await putPassword(current, next, signOutOthers);
      } catch (thrown) {
        if (!isAppError(thrown) || thrown.reason !== 'reauth_required') throw thrown;
        await client.POST('/v1/auth/reauth', { body: { password: current } });
        await putPassword(current, next, signOutOthers);
      }
    },
    answerSignIn: async (id, answer) => {
      await client.POST('/v1/me/security/sign-ins/{id}/answer', {
        params: { path: { id } },
        body: { answer },
      });
    },
  };
};

/** The app's calls, on the signed member client. */
export const securityCalls = createSecurityCalls(api as unknown as SignedClient);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A sign-in id from PM6's link must be a well-formed id before anything is shown or sent. */
export const isSignInId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value);

/** How long a hint from a link may be once cleaned (a device model or a city). */
export const HINT_MAX = 60;

/**
 * A device or city from PM6's link: display only, never trusted. Control characters go, spaces
 * fold, and it is cut to `HINT_MAX`; rendered as plain text. Null when nothing is left.
 */
export const linkHint = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  // Control characters (C0, DEL and C1) become spaces before the spaces are folded.
  const visible = Array.from(value, (char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? ' ' : char;
  }).join('');
  const clean = visible.replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, HINT_MAX) : null;
};

/** PM5's catalogue key for a device with no model: the N18 wording by platform. */
export const unknownDeviceKey = (device: MemberSession['device']) =>
  device?.platform === 'ios'
    ? 'n18.device.unknown.ios'
    : device?.platform === 'android'
      ? 'n18.device.unknown.android'
      : 'n18.device.unknown.other';

/** PM5 says "active now" for a session used in the last five minutes. */
export const ACTIVE_NOW_MS = 5 * 60_000;

/**
 * When a session was last used, as PM5 shows it: "active now" (returned as null) within
 * `ACTIVE_NOW_MS`, else a relative time in the app's language ("2 hours ago"), through
 * `timeAgo` (P-1004: the engine's `Intl.RelativeTimeFormat` when it has one, else our own words).
 */
export const lastUsed = (
  iso: string,
  now: number,
  locale: string,
  t: (key: MessageKey) => string,
): string | null => {
  const ms = now - new Date(iso).getTime();
  if (ms < ACTIVE_NOW_MS) return null;
  // Naija Pidgin has no Intl data: English.
  const lang = locale === 'pcm' ? 'en' : locale;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return timeAgo(minutes, 'minute', lang, t);
  const hours = Math.round(minutes / 60);
  if (hours < 24) return timeAgo(hours, 'hour', lang, t);
  return timeAgo(Math.round(hours / 24), 'day', lang, t);
};
