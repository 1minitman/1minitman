import { createAdminClient } from '@1minitman/contracts/client';
import { queryOptions } from '@tanstack/react-query';
import { heardApiDate } from './api-clock';
import { env } from './env';
import { lockSession } from './session-lock';
import { isPreAuth, sessionRedirect, type SessionRedirect } from './session-redirect';

const client = { platform: 'web', version: env.version } as const;

/**
 * The console's API client, typed from the OpenAPI document. It calls `/admin/v1/...` on the
 * console's own origin, never an API host: the session cookie is HttpOnly and SameSite=Strict,
 * so it only travels same-origin (MOD-01-API-01). The Vite dev server proxies the path to the
 * local API; in hosted environments the edge forwards it.
 */
export const api = createAdminClient({
  baseUrl: window.location.origin,
  credentials: 'same-origin',
  client,
});

const query = (target: SessionRedirect) => {
  const params = new URLSearchParams();
  if (target.next) params.set('next', target.next);
  if (target.reason) params.set('reason', target.reason);
  const text = params.toString();
  return text ? `?${text}` : '';
};
let redirect = (target: SessionRedirect) => window.location.assign(target.to + query(target));
/** The router takes over the redirect once it exists, so no page reload is needed. */
export const onSessionRedirect = (handler: (target: SessionRedirect) => void) => {
  redirect = handler;
};

/**
 * While a route guard is reading the session it decides where to go itself, from the page
 * being opened. This middleware reads the page being left, so the two could name different
 * return addresses: during a guard it stands down.
 */
let guards = 0;
export const withoutSessionRedirect = async <T>(work: () => Promise<T>): Promise<T> => {
  guards += 1;
  try {
    return await work();
  } finally {
    guards -= 1;
  }
};

api.use({
  onResponse: async ({ response }) => {
    // Before anything else, and during a guard too: what time the API says it is.
    heardApiDate(response.headers.get('date'));
    if (guards > 0) return;
    if (response.status !== 401 && response.status !== 403) return;
    const problem = (await response
      .clone()
      .json()
      .catch(() => undefined)) as { reason?: unknown; cause?: unknown } | undefined;
    // Idle time locks the page where it is (admin spec A03); it does not leave it.
    if (
      response.status === 401 &&
      problem?.reason === 'session_expired' &&
      problem.cause === 'idle' &&
      !isPreAuth(window.location.pathname)
    ) {
      lockSession();
      return;
    }
    const target = sessionRedirect(
      response.status,
      typeof problem?.reason === 'string' ? problem.reason : undefined,
      window.location.pathname + window.location.search,
      typeof problem?.cause === 'string' ? problem.cause : undefined,
    );
    if (target) redirect(target);
  },
});

/**
 * `/health` and `/ready` are not under `/admin/v1`: they are public, need no session and are
 * read from the API host itself.
 */
const systemApi = createAdminClient({ baseUrl: env.apiUrl, credentials: 'omit', client });

export const healthQuery = queryOptions({
  queryKey: ['system', 'health'],
  queryFn: async () => {
    const { data, error } = await systemApi.GET('/health');
    if (error || !data) throw new Error('The API did not answer.');
    return data;
  },
  refetchInterval: 30_000,
  retry: false,
});

export const readinessQuery = queryOptions({
  queryKey: ['system', 'ready'],
  queryFn: async () => {
    // 503 carries the same body as 200: a degraded report is still a report. Any other error is
    // a problem document, not a report.
    const { data, error } = await systemApi.GET('/ready');
    const report = data ?? (error && 'checks' in error ? error : undefined);
    if (!report) throw new Error('The API did not answer.');
    return report;
  },
  refetchInterval: 30_000,
  retry: false,
});
