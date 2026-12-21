import { createDataExportCalls, downloadUrlOf } from './data-export';
import { AppError } from './errors';
import { createReauthCalls, needsReauth } from './reauth';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// The export and re-authentication calls (P-0728), against a mocked HTTP layer. Synthetic data.
const KEY = '0190f0f0-0000-7000-8000-00000000e001';
const EXPORT = {
  id: '0190f0f0-0000-7000-8000-00000000e002',
  status: 'requested',
  requested_on: '2026-12-21',
  requested_at: '2026-12-21T09:00:00.000Z',
  ready_at: null,
  link_expires_at: null,
  downloaded_at: null,
};
const refusal = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });
const link = (url: string) => ({ url, expires_at: '2026-12-21T09:05:00.000Z' });

test('request sends the Idempotency-Key; latest reads null for "never asked"', async () => {
  const client = { POST: jest.fn(async () => ({ data: EXPORT })), GET: jest.fn() };
  const calls = createDataExportCalls(client);
  await expect(calls.request(KEY)).resolves.toEqual(EXPORT);
  expect(client.POST).toHaveBeenCalledWith('/v1/me/export', {
    params: { header: { 'idempotency-key': KEY } },
  });
  client.GET.mockRejectedValueOnce(refusal('not_found', 404));
  await expect(calls.latest()).resolves.toBeNull();
  client.GET.mockRejectedValueOnce(refusal('internal', 500));
  await expect(calls.latest()).rejects.toMatchObject({ reason: 'internal' });
});

test('re-authentication: the password as typed, the code trimmed, and the start', async () => {
  const sent = {
    destination_hint: 'a***@example.test',
    resend_at: '2026-12-21T09:01:00.000Z',
    expires_at: '2026-12-21T09:10:00.000Z',
  };
  const client = {
    POST: jest.fn(async (path: string) => ({ data: path.endsWith('/start') ? sent : undefined })),
    GET: jest.fn(),
    PUT: jest.fn(),
    DELETE: jest.fn(),
  };
  const calls = createReauthCalls(client);
  await expect(calls.start()).resolves.toEqual(sent);
  await calls.password(' pass phrase ');
  await calls.code(' 123456 ');
  expect(client.POST.mock.calls.slice(1)).toEqual([
    ['/v1/auth/reauth', { body: { password: ' pass phrase ' } }],
    ['/v1/auth/reauth', { body: { code: '123456' } }],
  ]);
  expect(needsReauth(refusal('reauth_required', 403))).toBe(true);
  expect(needsReauth(refusal('forbidden', 403))).toBe(false);
});

describe('downloadUrlOf: https on the object store only', () => {
  test.each([
    'https://acct.r2.cloudflarestorage.com/exports/a.zip?X-Amz-Signature=x',
    'https://0123abcd.r2.cloudflarestorage.com/b/k',
  ])('opens %s', (url) => {
    expect(downloadUrlOf(link(url))).toBe(url);
  });

  test.each([
    'http://acct.r2.cloudflarestorage.com/exports/a.zip',
    'https://r2.cloudflarestorage.com/exports/a.zip',
    'https://.r2.cloudflarestorage.com/a',
    'https://acct.r2.cloudflarestorage.com.example.test/a',
    'https://example.test/?next=acct.r2.cloudflarestorage.com',
    'https://user:pw@acct.r2.cloudflarestorage.com/a',
    // A user name alone, with no password, is refused too (P-0783, #721 review).
    'https://someone@acct.r2.cloudflarestorage.com/a',
    'javascript:alert(1)',
    'not a url',
  ])('refuses %s', (url) => {
    expect(downloadUrlOf(link(url))).toBeNull();
  });
});
