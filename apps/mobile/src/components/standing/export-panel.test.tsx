import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { dataExportCalls, type DataExport } from '@/lib/data-export';
import { AppError } from '@/lib/errors';
import { reauthCalls } from '@/lib/reauth';
import { ExportPanel } from './export-panel';

// H6's export panel (P-0728) with mocked calls. Synthetic data only.
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/data-export', () => ({
  ...jest.requireActual('@/lib/data-export'),
  dataExportCalls: { latest: jest.fn(), request: jest.fn(), downloadLink: jest.fn() },
}));
jest.mock('@/lib/reauth', () => ({
  ...jest.requireActual('@/lib/reauth'),
  reauthCalls: { start: jest.fn(), password: jest.fn(), code: jest.fn() },
}));

const calls = jest.mocked(dataExportCalls);
const reauth = jest.mocked(reauthCalls);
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
const EXPORT = (change: Partial<DataExport> = {}): DataExport => ({
  id: '0190f0f0-0000-7000-8000-00000000e002',
  status: 'requested',
  requested_on: '2026-12-21',
  requested_at: '2026-12-21T09:00:00.000Z',
  ready_at: null,
  link_expires_at: null,
  downloaded_at: null,
  ...change,
});
const SIGNED = 'https://acct.r2.cloudflarestorage.com/exports/a.zip?X-Amz-Signature=x';

const show = async (online = true) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <ExportPanel locale="en" contact="privacy@example.test" online={online} />
    </QueryClientProvider>,
  );
};
const press = (id: string) => act(async () => fireEvent.press(screen.getByTestId(id)));
/** Waits until the button can be pressed (it is disabled while the latest export loads). */
const enabled = (id: string) =>
  waitFor(() => expect(screen.getByTestId(id).props.accessibilityState?.disabled).toBeFalsy());
const type = (id: string, text: string) =>
  act(async () => fireEvent.changeText(screen.getByTestId(id), text));

let openURL: jest.SpyInstance;
beforeEach(() => {
  // Reset, not clear: a test's mockRejectedValue must not reach the next one.
  jest.resetAllMocks();
  calls.latest.mockResolvedValue(null);
  openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
});

test('a request that needs re-auth: password, then the same key again; the field is cleared', async () => {
  calls.request.mockRejectedValueOnce(refusal('reauth_required', 403));
  calls.request.mockResolvedValueOnce(EXPORT());
  reauth.password.mockResolvedValue(undefined);
  await show();
  await enabled('h6.export.request');
  await press('h6.export.request');
  expect(screen.getByTestId('h6.reauth')).toBeOnTheScreen();
  await type('h6.reauth.secret', 'synthetic-pass');
  await press('h6.reauth.confirm');
  expect(reauth.password).toHaveBeenCalledWith('synthetic-pass');
  const [first, second] = calls.request.mock.calls.map(([key]) => key);
  expect(second).toBe(first);
  expect(screen.queryByTestId('h6.reauth')).toBeNull();
  expect(screen.getByTestId('h6.export.status')).toHaveTextContent(/preparing your copy/);
  expect(screen.queryByTestId('h6.export.request')).toBeNull();
});

test('a wrong password is said on the field (P-1012), keeps the form, and clears the field', async () => {
  calls.request.mockRejectedValue(refusal('reauth_required', 403));
  reauth.password.mockRejectedValue(refusal('invalid_credentials', 401));
  await show();
  await enabled('h6.export.request');
  await press('h6.export.request');
  await type('h6.reauth.secret', 'wrong');
  await press('h6.reauth.confirm');
  expect(screen.getByTestId('h6.reauth.secret.error')).toBeOnTheScreen();
  expect(screen.queryByTestId('h6.export.error')).toBeNull();
  expect(screen.getByTestId('h6.reauth')).toBeOnTheScreen();
  expect(screen.getByTestId('h6.reauth.secret').props.value).toBe('');
  expect(calls.request).toHaveBeenCalledTimes(1);
});

test('a pause during re-auth draws its countdown and holds Confirm and Send code (P-1012)', async () => {
  calls.request.mockRejectedValue(refusal('reauth_required', 403));
  reauth.password.mockRejectedValue(
    new AppError({
      ...refusal('locked', 423),
      until: new Date(Date.now() + 90_000).toISOString(),
    }),
  );
  await show();
  await enabled('h6.export.request');
  await press('h6.export.request');
  await type('h6.reauth.secret', 'wrong');
  await press('h6.reauth.confirm');
  expect(screen.getByTestId('h6.export.wait.timer')).toBeOnTheScreen();
  await type('h6.reauth.secret', 'again');
  expect(screen.getByTestId('h6.reauth.confirm')).toBeDisabled();
  expect(screen.getByTestId('h6.reauth.sendCode')).toBeDisabled();
});

test('"E-mail me a code instead": the code path, with where it went', async () => {
  calls.request.mockRejectedValueOnce(refusal('reauth_required', 403));
  calls.request.mockResolvedValueOnce(EXPORT());
  reauth.start.mockResolvedValue({
    destination_hint: 'p***@example.test',
    resend_at: '2026-12-21T09:01:00.000Z',
    expires_at: '2026-12-21T09:10:00.000Z',
  });
  await show();
  await enabled('h6.export.request');
  await press('h6.export.request');
  await press('h6.reauth.sendCode');
  expect(screen.getByText(/p\*\*\*@example\.test/)).toBeOnTheScreen();
  await type('h6.reauth.secret', '123456');
  await press('h6.reauth.confirm');
  expect(reauth.code).toHaveBeenCalledWith('123456');
  expect(reauth.password).not.toHaveBeenCalled();
  expect(calls.request).toHaveBeenCalledTimes(2);
});

test('ready: the download opens an object-store link after re-auth', async () => {
  calls.latest.mockResolvedValue(
    EXPORT({ status: 'ready', link_expires_at: '2026-12-28T09:00:00.000Z' }),
  );
  calls.downloadLink.mockRejectedValueOnce(refusal('reauth_required', 403));
  calls.downloadLink.mockResolvedValueOnce({ url: SIGNED, expires_at: '2026-12-21T09:05:00Z' });
  await show();
  expect(await screen.findByTestId('h6.export.status')).toHaveTextContent(
    'Your copy is ready to download until 28 December 2026.',
  );
  await press('h6.export.download');
  await type('h6.reauth.secret', 'synthetic-pass');
  await press('h6.reauth.confirm');
  expect(openURL).toHaveBeenCalledWith(SIGNED);
});

test('a link off the object store is never opened', async () => {
  calls.latest.mockResolvedValue(EXPORT({ status: 'ready' }));
  calls.downloadLink.mockResolvedValue({
    url: 'https://example.test/a.zip',
    expires_at: '2026-12-21T09:05:00Z',
  });
  await show();
  await enabled('h6.export.download');
  await press('h6.export.download');
  expect(openURL).not.toHaveBeenCalled();
  expect(screen.getByTestId('h6.export.error')).toHaveTextContent(/couldn't open the download/);
});

test('held names the contact; expired and failed offer a new request; offline sends nothing', async () => {
  calls.latest.mockResolvedValue(EXPORT({ status: 'held' }));
  await show();
  expect(await screen.findByTestId('h6.export.status')).toHaveTextContent(/privacy@example\.test/);
  expect(screen.queryByTestId('h6.export.request')).toBeNull();
  await screen.unmount();
  calls.latest.mockResolvedValue(EXPORT({ status: 'failed' }));
  await show(false);
  expect(await screen.findByTestId('h6.export.status')).toHaveTextContent(/request it again/);
  expect(screen.getByTestId('h6.export.request').props.accessibilityState?.disabled).toBe(true);
});

test('once a day: the shared rate-limit copy, no re-auth form', async () => {
  calls.request.mockRejectedValue(refusal('rate_limited', 429));
  await show();
  await enabled('h6.export.request');
  await press('h6.export.request');
  expect(screen.getByTestId('h6.export.error')).toBeOnTheScreen();
  expect(screen.queryByTestId('h6.reauth')).toBeNull();
});

test.each([
  ['expired', 410],
  ['illegal_state', 409],
  ['not_found', 404],
])(
  'a download link refused %s (P-1028, TRX-804, M13): the latest export is read again, Request returns',
  async (reason, status) => {
    calls.latest.mockResolvedValueOnce(EXPORT({ status: 'ready' }));
    calls.latest.mockResolvedValue(EXPORT({ status: 'expired' }));
    // The link first asks for re-auth; once the password is confirmed it is refused, and the
    // re-auth form goes with the ready export (reviewer, #1013).
    calls.downloadLink.mockRejectedValueOnce(refusal('reauth_required', 403));
    calls.downloadLink.mockRejectedValue(refusal(reason, status));
    reauth.password.mockResolvedValue(undefined);
    await show();
    await enabled('h6.export.download');
    await press('h6.export.download');
    expect(screen.getByTestId('h6.reauth')).toBeOnTheScreen();
    await type('h6.reauth.secret', 'synthetic-pass');
    await press('h6.reauth.confirm');
    expect(await screen.findByTestId('h6.export.request')).toBeOnTheScreen();
    expect(screen.queryByTestId('h6.reauth')).toBeNull();
    expect(screen.queryByTestId('h6.export.download')).toBeNull();
    expect(calls.latest).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('h6.export.status')).toHaveTextContent(/request a new one/);
    expect(screen.getByTestId('h6.export.error')).toBeOnTheScreen();
  },
);

test("a failed read of the latest export shows the read's own refusal (P-1028, TRX-804)", async () => {
  calls.latest.mockRejectedValue(refusal('rate_limited', 429));
  await show();
  const shown = await screen.findByTestId('h6.export.loadError');
  expect(shown).toHaveTextContent(/a lot of tries/);
  expect(shown).not.toHaveTextContent(/problem on our side/);
});
