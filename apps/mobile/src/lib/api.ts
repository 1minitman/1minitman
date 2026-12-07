import { HEADER } from '@1minitman/contracts';
import { createMemberClient } from '@1minitman/contracts/client';
import { queryOptions } from '@tanstack/react-query';
import type { z } from 'zod';
import { useSessionStore } from '@/stores/session';
import { appInfo } from './app-info';
import { env } from './env';
import { clientError, errorFromResponse } from './errors';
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

const readBody = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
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
    // A caller that cancels (a screen closed, a newer request) stops this one too.
    const onCallerAbort = () => controller.abort();
    input.signal.addEventListener('abort', onCallerAbort);

    let response: Response;
    try {
      response = await options.fetch(new Request(input, { headers, signal: controller.signal }));
    } catch (thrown) {
      // A request the caller cancelled is not a failure: the caller's abort is passed on.
      if (input.signal.aborted && !timedOut) throw thrown;
      throw clientError(timedOut ? 'timeout' : 'no_connection');
    } finally {
      clearTimeout(timer);
      input.signal.removeEventListener('abort', onCallerAbort);
    }

    if (response.ok) return response;
    throw errorFromResponse(
      response.status,
      await readBody(response),
      response.headers.get(HEADER.requestId),
    );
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
