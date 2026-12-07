import { HEADER } from '@1minitman/contracts';
import { createMemberClient } from '@1minitman/contracts/client';
import { queryOptions } from '@tanstack/react-query';
import type { z } from 'zod';
import { useSessionStore } from '@/stores/session';
import { appInfo } from './app-info';
import { env } from './env';
import { clientError, errorFromResponse, isAppError } from './errors';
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
}

const parseJson = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

/**
 * The `fetch` every API call goes through. It says which build is calling, signs the request
 * when a member is signed in, gives up after the timeout, and turns every failure into an
 * `AppError` (1MM-STD-13 section 6.1), so a call either returns data or throws one.
 *
 * Refreshing an expired access token is the auth module's (MOD-03): `session_expired` reaches
 * the caller as an `AppError` of the `auth` class until then.
 */
export const createApiFetch =
  (options: ApiFetchOptions) =>
  async (input: Request): Promise<Response> => {
    const headers = new Headers(input.headers);
    if (options.platform) headers.set(CLIENT_PLATFORM_HEADER, options.platform);
    headers.set(CLIENT_VERSION_HEADER, options.version);
    const token = options.accessToken();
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

/** Typed client for the member surface (/v1), generated from the API's OpenAPI document. */
export const api = createMemberClient({
  baseUrl: env.apiUrl,
  fetch: createApiFetch({
    fetch: (...args) => globalThis.fetch(...args),
    timeoutMs: REQUEST_POLICY.timeoutMs,
    platform: appInfo.platform,
    version: appInfo.version,
    accessToken: () => useSessionStore.getState().accessToken,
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
