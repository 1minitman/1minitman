import type { Page, Request, Route } from '@playwright/test';
import { API_URL, APP_URL } from '../playwright.config';

/**
 * A stand-in for the member API's sign-in routes (MOD-03-API-04, -09). Each test says how each
 * route answers; every request that reaches it is recorded with its headers and body. The
 * browser checks CORS for real, so the preflight is answered the way the API's CORS middleware
 * answers the web app's origin.
 */
export interface Answer {
  status?: number;
  json?: unknown;
  /** Hold the answer this long, to make requests overlap. */
  delayMs?: number;
}
export type Handler = (request: Request) => Answer | Promise<Answer>;

export interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

const cors = {
  'access-control-allow-origin': APP_URL,
  'access-control-allow-credentials': 'true',
  'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, x-client-mode, x-csrf, x-client-platform, x-client-version, x-request-id, idempotency-key',
};

export const problem = (status: number, reason: string, extra: Record<string, unknown> = {}) => ({
  status,
  json: {
    type: `https://errors.1minitman.test/${reason}`,
    title: reason,
    status,
    instance: '/v1',
    request_id: 'req_e2e00000',
    reason,
    ...extra,
  },
});

export const SIGNED_IN = {
  status: 'signed_in',
  token_type: 'Bearer',
  access_token: 'access-1',
  access_token_expires_at: '2030-01-01T00:00:00.000Z',
  refresh_token_expires_at: '2030-01-31T00:00:00.000Z',
  account_status: 'active',
  onboarding_step: null,
  new_device: false,
};

export const ME = {
  id: '00000000-0000-4000-8000-000000000001',
  email: 'member@example.test',
  email_verified_at: '2026-12-01T00:00:00.000Z',
  first_name: 'Ada',
  last_name: null,
  status: 'active',
  role: 'BASIC',
  plan: 'free',
  is_verified: false,
  onboarding_step: 10,
  onboarding_completed_at: '2026-12-01T00:00:00.000Z',
  locale: 'en',
  country: 'NG',
};

/** Routes `/v1/**` to `handlers` (keyed `METHOD /path`); unknown routes answer 404. */
export const mockMemberApi = async (page: Page, handlers: Record<string, Handler>) => {
  const seen: Seen[] = [];
  await page.route(`${API_URL}/v1/**`, async (route: Route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const path = new URL(request.url()).pathname;
    const raw = request.postData();
    seen.push({
      method: request.method(),
      path,
      headers: await request.allHeaders(),
      body: raw ? (JSON.parse(raw) as unknown) : undefined,
    });
    const handler = handlers[`${request.method()} ${path}`];
    const answer: Answer = handler ? await handler(request) : problem(404, 'not_found');
    if (answer.delayMs) await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
    await route.fulfill({
      status: answer.status ?? 200,
      headers: cors,
      ...(answer.json === undefined ? {} : { json: answer.json }),
    });
  });
  return seen;
};

/** No refresh cookie: boot lands on L1 with nothing said. */
export const noSession: Handler = () => problem(401, 'unauthenticated');
