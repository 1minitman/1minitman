import { HEADER } from '@1minitman/contracts';
import { createMemberClient } from '@1minitman/contracts/client';
import { queryOptions } from '@tanstack/react-query';
import type { z } from 'zod';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';
import { appInfo } from './app-info';
import { env } from './env';
import { AppError, clientError, errorFromResponse, isAppError, STANDING_REFUSALS } from './errors';
import { REQUEST_POLICY } from './policy';

// Named by GAP-MOD00-39 (b); the API's request metrics read them.
const CLIENT_PLATFORM_HEADER = 'X-Client-Platform';
const CLIENT_VERSION_HEADER = 'X-Client-Version';

export interface ApiFetchOptions {
  fetch: typeof globalThis.fetch;
  timeoutMs: number;
  platform: string | undefined;
  version: string;
  accessToken: () => string | null;
  /**
   * The auth client's refresh (MOD-03-MOB-01): the next access token, or null when the session
   * has ended. Without it a `401` reaches the caller as it is.
   */
  refresh?: () => Promise<string | null>;
  /** When the current access token stops working, in epoch milliseconds; null when unknown. */
  accessTokenExpiresAt?: () => number | null;
  now?: () => number;
  /**
   * Told of a refusal that says the account itself changed mid-session (`STANDING_REFUSALS`:
   * suspended or banned, deletion pending), so the member is read again and the guards route
   * (P-1012, X4). The refusal still reaches the caller.
   */
  onStandingRefusal?: (error: AppError) => void;
}

/** An access token this close to its end is refreshed before the call, not after a `401`. */
export const REFRESH_AHEAD_MS = 30_000;

/**
 * The `401` reasons that say the access token itself was refused (`platform/auth/member.ts`): no
 * token or an expired one (`unauthenticated`), or a revoked session (`session_expired`).
 */
export const TOKEN_REFUSALS: ReadonlySet<string> = new Set(['unauthenticated', 'session_expired']);

/** The refusal a call gets, without being sent, when its session has ended. */
const sessionEnded = () =>
  new AppError({
    reason: 'session_expired',
    status: 401,
    requestId: null,
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const parseJson = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

const sendWith =
  (options: ApiFetchOptions) =>
  async (input: Request, token: string | null): Promise<Response> => {
    const headers = new Headers(input.headers);
    if (options.platform) headers.set(CLIENT_PLATFORM_HEADER, options.platform);
    headers.set(CLIENT_VERSION_HEADER, options.version);
    // The member's app language (P-1085, survey M-15): the API's message rules read it.
    headers.set('Accept-Language', usePreferencesStore.getState().locale);
    if (token) headers.set('Authorization', `Bearer ${token}`);

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs);
    // A caller that cancels (a screen closed, a newer request) stops this one too. A signal
    // that was aborted before the call started never fires the event, so it is checked first.
    const onCallerAbort = () => controller.abort();
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', onCallerAbort);

    try {
      const response = await options.fetch(
        new Request(input, { headers, signal: controller.signal }),
      );
      // The body is read here, inside the timeout: a connection that stalls after the headers
      // would otherwise leave the caller waiting with no limit.
      // The API answers in JSON, so the body is read as text. A route that returns a file must
      // not come through here: media is fetched from its presigned address, not from the API.
      const body = await response.text();
      if (response.ok) {
        return new Response(body.length > 0 ? body : null, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }
      throw errorFromResponse(
        response.status,
        parseJson(body),
        response.headers.get(HEADER.requestId),
      );
    } catch (thrown) {
      if (isAppError(thrown)) throw thrown;
      // A request the caller cancelled is not a failure: the caller's abort is passed on.
      if (input.signal.aborted && !timedOut) throw thrown;
      throw clientError(timedOut ? 'timeout' : 'no_connection');
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onCallerAbort);
    }
  };

/**
 * The `fetch` every API call goes through. It says which build is calling, signs the request
 * when a member is signed in, gives up after the timeout, and turns every failure into an
 * `AppError` (1MM-STD-13 section 6.1), so a call either returns data or throws one.
 *
 * With `refresh` (MOD-03-MOB-01): an access token within `REFRESH_AHEAD_MS` of its end is renewed
 * first, and a signed call refused because of its access token (`TOKEN_REFUSALS`) is sent once
 * more with a renewed token. Any other `401`, such as a wrong current password
 * (`invalid_credentials`, which counts toward the pause), reaches the caller as it is, and so does
 * the refusal when the session has ended.
 */
export const createApiFetch = (options: ApiFetchOptions) => {
  const call = signedFetch(options);
  return async (input: Request): Promise<Response> => {
    try {
      return await call(input);
    } catch (thrown) {
      if (isAppError(thrown) && STANDING_REFUSALS.has(thrown.reason)) {
        options.onStandingRefusal?.(thrown);
      }
      throw thrown;
    }
  };
};

const signedFetch = (options: ApiFetchOptions) => {
  const send = sendWith(options);
  return async (input: Request): Promise<Response> => {
    let token = options.accessToken();
    const { refresh } = options;
    if (!token || !refresh) return send(input, token);
    const expiresAt = options.accessTokenExpiresAt?.() ?? null;
    const now = (options.now ?? Date.now)();
    if (expiresAt !== null && expiresAt - now <= REFRESH_AHEAD_MS) token = await refresh();
    // A signed call with no session left can only be refused: it is not sent.
    if (!token) throw sessionEnded();
    // The body can be read once: a copy is kept for the one retry.
    const again = input.clone();
    try {
      return await send(input, token);
    } catch (thrown) {
      if (!isAppError(thrown) || thrown.status !== 401 || !TOKEN_REFUSALS.has(thrown.reason)) {
        throw thrown;
      }
      const renewed = await refresh();
      if (!renewed) throw thrown;
      return send(again, renewed);
    }
  };
};

let refreshHandler: (() => Promise<string | null>) | null = null;

let standingHandler: ((error: AppError) => void) | null = null;

/** The auth client (`lib/auth/session`) says what a mid-session standing refusal does (X4). */
export const setStandingRefusalHandler = (handler: ((error: AppError) => void) | null) => {
  standingHandler = handler;
};

/** The auth client (`lib/auth/session`) says how an access token is renewed. */
export const setAccessTokenRefresh = (handler: (() => Promise<string | null>) | null) => {
  refreshHandler = handler;
};

/** Typed client for the member surface (/v1), generated from the API's OpenAPI document. */
export const api = createMemberClient({
  baseUrl: env.apiUrl,
  fetch: createApiFetch({
    fetch: (...args) => globalThis.fetch(...args),
    timeoutMs: REQUEST_POLICY.timeoutMs,
    platform: appInfo.platform,
    version: appInfo.version,
    accessToken: () => useSessionStore.getState().accessToken,
    accessTokenExpiresAt: () => useSessionStore.getState().accessTokenExpiresAt,
    refresh: () => (refreshHandler ? refreshHandler() : Promise.resolve(null)),
    onStandingRefusal: (error) => standingHandler?.(error),
  }),
});

/**
 * Checks a response body against its contract schema. A body that does not match is
 * `bad_response` (1MM-STD-13 section 4.2), never a crash further into the screen.
 */
export const parseResponse = <T>(schema: z.ZodType<T>, data: unknown): T => {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw clientError('bad_response');
  return parsed.data;
};

export const healthQuery = queryOptions({
  queryKey: ['system', 'health'],
  queryFn: async ({ signal }) => {
    const { data } = await api.GET('/health', { signal });
    if (!data) throw clientError('bad_response');
    return data;
  },
});
