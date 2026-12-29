import { LOCALES, type Locale } from '@1minitman/i18n';
import { MeSchema, TokenPairSchema, type TokenPair } from '@1minitman/contracts';
import { createMemberClient } from '@1minitman/contracts/client';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore, type SessionMember } from '@/stores/session';
import {
  createApiFetch,
  parseResponse,
  REFRESH_AHEAD_MS,
  setAccessTokenRefresh,
  setStandingRefusalHandler,
} from '../api';
import { appInfo } from '../app-info';
import { env } from '../env';
import { clientError } from '../errors';
import { outbox } from '../outbox';
import { flushBeforeSignOut } from '../sign-out-flush';
import { REQUEST_POLICY } from '../policy';
import { SECURE_KEYS, secureStore } from '../storage/secure';
import { createRefresher, type AccessToken } from './refresh';
import { noteFreshMe } from './restored-me';

/** What the session client needs from the outside; the app's are below, tests pass their own. */
export interface SessionDeps {
  readRefreshToken: () => Promise<string | null>;
  saveRefreshToken: (token: string) => Promise<void>;
  /** `POST /v1/auth/refresh`. */
  exchange: (refreshToken: string) => Promise<TokenPair>;
  /** `GET /v1/me`, signed with the given access token. */
  fetchMe: (accessToken: string, signal?: AbortSignal) => Promise<SessionMember>;
  /** `POST /v1/auth/logout`, signed with the given access token. */
  logout: (accessToken: string) => Promise<void>;
  /**
   * P-1046 (TRX-822): `DELETE /v1/me/push-tokens` for this device's push token, signed with the
   * given access token; nothing when the device has no token.
   */
  forgetPushToken?: (accessToken: string) => Promise<void>;
  /**
   * P-1184 (TRX-958): one last, bounded send of what is still queued, while the session can still
   * sign it. Never after the logout: what is left then is deleted with the member's data.
   */
  flushBeforeSignOut?: () => Promise<unknown>;
  now?: () => number;
  /** Says who is signed in to the offline outbox (GAP-MOD00-59 (g)). */
  setOutboxMember: (id: string) => void;
  setLocale: (locale: Locale) => void;
  store: () => {
    member: SessionMember | null;
    accessToken: string | null;
    /** When the access token stops working, in epoch milliseconds; null when unknown. */
    accessTokenExpiresAt?: number | null;
    setMember: (member: SessionMember) => void;
    setAccessToken: (token: string, expiresAt?: number | null) => void;
  };
}

const isLocale = (value: string): value is Locale => (LOCALES as readonly string[]).includes(value);

/**
 * The member's session on this device (MOD-03-MOB-01): sign-in hands it a token pair, a cold
 * start restores it from the refresh token, the API client renews the access token through it,
 * and sign-out ends it. Who the member is (`GET /v1/me`) is known before the access token is put
 * where the app's calls read it.
 */
export const createSessionClient = (deps: SessionDeps) => {
  let ended: (reason: string) => Promise<void> = () => Promise.resolve();
  let rereading: Promise<void> | null = null;

  const { refresh, remember } = createRefresher({
    readRefreshToken: deps.readRefreshToken,
    saveRefreshToken: deps.saveRefreshToken,
    exchange: deps.exchange,
    // While a session is being entered, the token waits until the member is known (`enter`).
    onAccessToken: (access) => {
      if (deps.store().member) deps.store().setAccessToken(access.token, access.expiresAt);
    },
    onSessionEnded: (reason) => ended(reason),
  });

  /**
   * The member first, then the token (MOD-03 plan v1.1 and v1.2): the outbox learns whose queue
   * it holds, and sends it, before any call can be signed; the device takes the member's
   * language; the guards read the member; the token's arrival lets the app's calls go out.
   */
  const enter = (member: SessionMember, access: AccessToken) => {
    deps.setOutboxMember(member.id);
    if (isLocale(member.locale)) deps.setLocale(member.locale);
    deps.store().setMember(member);
    deps.store().setAccessToken(access.token, access.expiresAt);
    return member;
  };

  return {
    /** The next access token for the API client; null once the session has ended. */
    refreshAccessToken: async () => (await refresh())?.token ?? null,

    /**
     * Cold start: a stored refresh token becomes a session again. Null when there is none, or
     * when the server has ended it. No answer rejects, and the stored token stays for the next
     * try. The refresh is never cancelled by the caller: an answer the app stopped waiting for
     * would leave it holding a used token.
     */
    restore: async (signal?: AbortSignal): Promise<SessionMember | null> => {
      const access = await refresh();
      if (!access) return null;
      return enter(await deps.fetchMe(access.token, signal), access);
    },

    /**
     * After any sign-in or sign-up answer that carries a token pair (MOD-03-MOB-02 to -07). The
     * refresh token is saved first: a sign-in that cannot keep it does not go on.
     */
    begin: async (pair: TokenPair, signal?: AbortSignal): Promise<SessionMember> => {
      await deps.saveRefreshToken(pair.refresh_token);
      remember(pair.refresh_token);
      const access = {
        token: pair.access_token,
        expiresAt: Date.parse(pair.access_token_expires_at),
      };
      return enter(await deps.fetchMe(access.token, signal), access);
    },

    /**
     * Sign-out: the server ends this session when it can be reached; then everything of the
     * member is removed from the device, whatever the server answered.
     */
    signOut: async (): Promise<void> => {
      // P-1046 (TRX-822): the server's session ends too, even after the app sat idle past the
      // access token's life: the token is renewed first when it has run out or is about to. This
      // device's push token is removed, then the session is logged out (which forgets the
      // session's push tokens as well). Each call is best effort: a failed removal never skips
      // the logout, and the device is cleared whatever the server answered.
      const { accessToken, accessTokenExpiresAt } = deps.store();
      const now = (deps.now ?? Date.now)();
      const live =
        accessToken !== null &&
        accessTokenExpiresAt !== undefined &&
        accessTokenExpiresAt !== null &&
        accessTokenExpiresAt - now > REFRESH_AHEAD_MS;
      const token = live
        ? accessToken
        : ((await refresh().catch(() => null))?.token ?? accessToken);
      // P-1184 (TRX-958): before the session is revoked, never after.
      if (deps.flushBeforeSignOut) await deps.flushBeforeSignOut().catch(() => undefined);
      if (token) {
        if (deps.forgetPushToken) await deps.forgetPushToken(token).catch(() => undefined);
        await deps.logout(token).catch(() => undefined);
      }
      remember(null);
      await ended('signed_out');
    },

    /**
     * A mid-session refusal said the account changed (403 `suspended`, 409 `deletion_state`;
     * P-1012, X4): who the member is is read again, so the guards route on the new status (H6
     * for a suspension or ban). Calls refused together read it once. A read that fails leaves
     * the member as it was.
     */
    rereadMember: (): Promise<void> => {
      const token = deps.store().accessToken;
      if (!token || !deps.store().member) return Promise.resolve();
      rereading ??= deps
        .fetchMe(token)
        .then((member) => {
          if (deps.store().member?.id === member.id) deps.store().setMember(member);
        })
        .catch(() => undefined)
        .finally(() => {
          rereading = null;
        });
      return rereading;
    },

    /** What a session ended by the server (or by sign-out) clears: set by the app's providers. */
    onSessionEnded: (handler: (reason: string) => Promise<void>) => {
      ended = handler;
    },
  };
};

export type SessionClient = ReturnType<typeof createSessionClient>;

/**
 * Calls made with no member token and no refresh: the refresh itself, the first `me`, and the
 * sign-in, sign-up and verify requests of MOD-03-MOB-02 to -07, which use it too.
 */
export const unsignedApi = createMemberClient({
  baseUrl: env.apiUrl,
  fetch: createApiFetch({
    fetch: (...args) => globalThis.fetch(...args),
    timeoutMs: REQUEST_POLICY.timeoutMs,
    platform: appInfo.platform,
    version: appInfo.version,
    accessToken: () => null,
  }),
});

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

/**
 * `GET /v1/me` with a fresh access token (restore and sign-in); the answer also goes to the query
 * cache through `noteFreshMe` (P-1101), so no screen asks for it again a moment later.
 */
export const readMe = async (accessToken: string, signal?: AbortSignal): Promise<SessionMember> => {
  const { data } = await unsignedApi.GET('/v1/me', {
    headers: bearer(accessToken),
    ...(signal ? { signal } : {}),
  });
  const me = parseResponse(MeSchema, data);
  // P-1101: the tabs' unread badge reads the same answer instead of fetching it again.
  noteFreshMe(me);
  return {
    id: me.id,
    status: me.status,
    onboarding_step: me.onboarding_step,
    onboarding_completed_at: me.onboarding_completed_at,
    locale: me.locale,
    first_name: me.first_name,
  };
};

export const session = createSessionClient({
  readRefreshToken: () => secureStore.get(SECURE_KEYS.refreshToken),
  saveRefreshToken: (token) => secureStore.set(SECURE_KEYS.refreshToken, token),
  exchange: async (refreshToken) => {
    const { data } = await unsignedApi.POST('/v1/auth/refresh', {
      body: { refresh_token: refreshToken },
    });
    if (!data) throw clientError('bad_response');
    return parseResponse(TokenPairSchema, data);
  },
  fetchMe: readMe,
  logout: async (accessToken) => {
    await unsignedApi.POST('/v1/auth/logout', { headers: bearer(accessToken) });
  },
  // Loaded only at sign-out: the push module needs the native notifications library.
  forgetPushToken: async (accessToken) => {
    const { pushToken } = await import('../permissions/notifications');
    const token = await pushToken();
    if (!token) return;
    await unsignedApi.DELETE('/v1/me/push-tokens', {
      headers: bearer(accessToken),
      body: { token },
    });
  },
  flushBeforeSignOut: () => flushBeforeSignOut(),
  setOutboxMember: (id) => outbox.setMember(id),
  setLocale: (locale) => usePreferencesStore.getState().setLocale(locale),
  store: () => useSessionStore.getState(),
});

setAccessTokenRefresh(session.refreshAccessToken);
let standingRefused: () => void = () => undefined;

/**
 * What else a standing refusal refreshes (P-1102): set by the app's providers, which refetch the
 * account status and entitlements at once. Returns the stop function.
 */
export const onStandingRefused = (handler: () => void): (() => void) => {
  standingRefused = handler;
  return () => {
    if (standingRefused === handler) standingRefused = () => undefined;
  };
};

setStandingRefusalHandler(() => {
  standingRefused();
  void session.rereadMember();
});
