import { createMemberClient } from '@1minitman/contracts/client';
import { queryOptions } from '@tanstack/react-query';
import { createDeviceId } from './device-id';
import { env } from './env';
import { createSession, type FetchLike } from './session';

const client = { platform: 'web', version: __APP_VERSION__ } as const;

/**
 * A wrapper round every request the app sends, refreshes included, for the maintenance and
 * read-only rules: MOD-02-WEB-03 (P-0257, #260) installs it in `maintenance/store.ts`. It wraps
 * the bare `fetch`, inside the session, so a request it refuses is never refreshed and resent.
 * Until one is installed it passes everything through.
 */
export type RequestGuard = (next: FetchLike) => FetchLike;
let guard: RequestGuard = (next) => next;
export const installRequestGuard = (next: RequestGuard) => {
  guard = next;
};
const guarded: FetchLike = (request) => guard((sent) => globalThis.fetch(sent))(request);

/**
 * The member session of this tab (`session.ts`). Refreshes are serialised across tabs with
 * `navigator.locks`, or a BroadcastChannel where locks are missing.
 */
export const session = createSession({
  refresh: async () => {
    const { data, error, response } = await api.POST('/v1/auth/refresh', { body: {} });
    if (data) return { ok: true, accessToken: data.access_token };
    const reason = (error as { reason?: unknown } | undefined)?.reason;
    return { ok: false, reason: typeof reason === 'string' ? reason : `http_${response.status}` };
  },
  locks: typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : undefined,
  channel:
    typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('1minitman.session'),
});

/**
 * Typed client for the member surface (/v1) in cookie mode (MOD-03-API-09): every request sends
 * `X-Client-Mode: web` and `X-CSRF: 1` with credentials, so the refresh token stays in its
 * HttpOnly cookie. The access token is added by the session.
 */
export const api = createMemberClient({
  baseUrl: env.apiUrl,
  webSession: true,
  client,
  fetch: session.wrapFetch(guarded),
});

/** This browser's device id for sign-in (rule 11). */
export const deviceId = createDeviceId(() =>
  typeof localStorage === 'undefined' ? undefined : localStorage,
);

/** `/health` is public and needs no session: a plain client, no cookie, no mode headers. */
const systemApi = createMemberClient({ baseUrl: env.apiUrl, credentials: 'omit', client });

export const healthQuery = queryOptions({
  queryKey: ['system', 'health'],
  queryFn: async () => {
    const { data, error } = await systemApi.GET('/health');
    if (error || !data) throw new Error('The API did not answer.');
    return data;
  },
  retry: false,
});
