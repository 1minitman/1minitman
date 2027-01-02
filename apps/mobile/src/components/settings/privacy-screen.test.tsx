import { CONSENT_RECORD_KINDS } from '@1minitman/contracts';
import { createTranslator, type MessageKey } from '@1minitman/i18n';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';
import Privacy from '@/app/settings/privacy';
import { securityCalls } from '@/lib/auth/security';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { dataExportCalls } from '@/lib/data-export';
import { AppError } from '@/lib/errors';
import { readLegalDocument } from '@/lib/legal';
import { useNetworkStore } from '@/lib/network';
import { privacyCalls, type MyConsents } from '@/lib/privacy';
import { standingCalls } from '@/lib/standing';
import { STANDING } from '@/lib/standing.test-support';

// LG6 Privacy and data (P-1439) against a stand-in API and router. Synthetic values only.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('@/lib/privacy', () => ({
  ...jest.requireActual('@/lib/privacy'),
  privacyCalls: { consents: jest.fn(), setSensitive: jest.fn() },
}));
jest.mock('@/lib/auth/security', () => ({
  ...jest.requireActual('@/lib/auth/security'),
  securityCalls: { sessions: jest.fn() },
}));
jest.mock('@/lib/standing', () => ({
  ...jest.requireActual('@/lib/standing'),
  standingCalls: { read: jest.fn() },
}));
jest.mock('@/lib/data-export', () => ({
  ...jest.requireActual('@/lib/data-export'),
  dataExportCalls: { latest: jest.fn(), request: jest.fn(), downloadLink: jest.fn() },
}));
jest.mock('@/lib/legal', () => ({
  ...jest.requireActual('@/lib/legal'),
  readLegalDocument: jest.fn(),
}));

const consents = jest.mocked(privacyCalls.consents);
const setSensitive = jest.mocked(privacyCalls.setSensitive);
const DOC = { kind: 'privacy', version: '3.1', locale: 'en' };
const AT = '2026-12-20T09:00:00.000Z';
const current = (
  kind: string,
  action: 'granted' | 'withdrawn',
  erase_by: string | null = null,
) => ({
  kind,
  action,
  version: '3.1',
  document: DOC,
  created_at: AT,
  erase_by,
});
const item = (id: string, kind: string, action: 'granted' | 'withdrawn') => ({
  id: `0190f0f0-0000-7000-8000-00000000000${id}`,
  kind,
  action,
  version: '3.1',
  document: DOC,
  screen_code: 'LG6',
  created_at: AT,
});
const page = (over: Partial<MyConsents> = {}) =>
  ({
    current: [],
    items: [],
    next_cursor: null,
    prev_cursor: null,
    has_more: false,
    ...over,
  }) as unknown as MyConsents;

const show = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <Privacy />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  useNetworkStore.setState({ online: true });
  useConfigStore.setState({
    config: CONFIG({ contacts: { help: 'help@example.test', privacy: 'dpo@example.test' } }),
  });
  jest.mocked(securityCalls.sessions).mockResolvedValue([{}, {}] as never);
  jest
    .mocked(standingCalls.read)
    .mockResolvedValue(
      STANDING({ status: 'active', restriction: null, actions: ['help', 'delete'] } as never),
    );
  jest.mocked(dataExportCalls.latest).mockResolvedValue(null as never);
  jest.mocked(readLegalDocument).mockResolvedValue({ ...DOC, version: '3.1' } as never);
});

test('the rows in the plan order; devices, the DPO, the legal pages and delete open their way', async () => {
  consents.mockResolvedValue(page());
  await show();
  expect(await screen.findByTestId('lg6.history.empty')).toHaveTextContent(
    'No consents recorded yet.',
  );
  expect(screen.getByTestId('lg6.genotype')).toHaveProp('value', false);
  expect(screen.getByTestId('lg6.faith')).toHaveProp('value', false);
  // Hidden: marketing (GAP-MOD16-73) and face data (PM4 not built).
  expect(screen.queryByText('News and offers')).toBeNull();
  expect(screen.queryByText(/Face data/)).toBeNull();

  await fireEvent.press(await screen.findByTestId('lg6.sessions'));
  expect(mockRouter.push).toHaveBeenCalledWith('/settings/security');
  const mail = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
  await fireEvent.press(screen.getByTestId('lg6.dpo'));
  expect(mail).toHaveBeenCalledWith('mailto:dpo@example.test');
  await fireEvent.press(screen.getByTestId('lg6.policy'));
  expect(mockRouter.push).toHaveBeenCalledWith('/legal/privacy');
  await fireEvent.press(screen.getByTestId('lg6.terms'));
  expect(mockRouter.push).toHaveBeenCalledWith('/legal/terms');
  await fireEvent.press(await screen.findByTestId('lg6.deleteAccount'));
  expect(mockRouter.push).toHaveBeenCalledWith('/account/delete');
});

test('no DPO address in config, and delete not offered: neither row', async () => {
  useConfigStore.setState({ config: CONFIG({ contacts: { help: 'help@example.test' } }) });
  jest
    .mocked(standingCalls.read)
    .mockResolvedValue(
      STANDING({ status: 'active', restriction: null, actions: ['help'] } as never),
    );
  consents.mockResolvedValue(page());
  await show();
  await screen.findByTestId('lg6.history.empty');
  await waitFor(() => expect(standingCalls.read).toHaveBeenCalled());
  expect(screen.queryByTestId('lg6.dpo')).toBeNull();
  expect(screen.queryByTestId('lg6.deleteAccount')).toBeNull();
});

test('switching on asks for consent with the policy and its version; only "I agree" sends it', async () => {
  consents.mockResolvedValue(page());
  setSensitive.mockResolvedValue({} as never);
  await show();
  await fireEvent(await screen.findByTestId('lg6.genotype'), 'valueChange', true);
  expect(setSensitive).not.toHaveBeenCalled();
  expect(screen.getByTestId('lg6.sheet.purpose')).toBeOnTheScreen();
  expect(await screen.findByTestId('lg6.sheet.version')).toHaveTextContent(
    'Privacy Policy, version 3.1',
  );
  await fireEvent.press(screen.getByTestId('lg6.sheet.policy'));
  expect(mockRouter.push).toHaveBeenCalledWith('/legal/privacy');
  // Not now: nothing is sent, the switch stays off.
  await fireEvent.press(screen.getByTestId('lg6.sheet.cancel'));
  expect(screen.queryByTestId('lg6.sheet')).toBeNull();
  expect(screen.getByTestId('lg6.genotype')).toHaveProp('value', false);
  expect(setSensitive).not.toHaveBeenCalled();

  consents.mockResolvedValue(page({ current: [current('genotype', 'granted')] } as never));
  await fireEvent(screen.getByTestId('lg6.genotype'), 'valueChange', true);
  await fireEvent.press(screen.getByTestId('lg6.sheet.confirm'));
  expect(setSensitive).toHaveBeenCalledWith('genotype', true);
  await waitFor(() => expect(screen.getByTestId('lg6.genotype')).toHaveProp('value', true));
  expect(screen.queryByTestId('lg6.sheet')).toBeNull();
});

test('switching off asks first; once withdrawn the switch says when the data goes', async () => {
  consents.mockResolvedValue(page({ current: [current('faith', 'granted')] } as never));
  setSensitive.mockResolvedValue({} as never);
  await show();
  await waitFor(() => expect(screen.getByTestId('lg6.faith')).toHaveProp('value', true));
  await fireEvent(screen.getByTestId('lg6.faith'), 'valueChange', false);
  expect(screen.getByTestId('lg6.sheet.off')).toHaveTextContent(/take it off your profile/);
  consents.mockResolvedValue(
    page({ current: [current('faith', 'withdrawn', '2027-01-31T00:00:00.000Z')] } as never),
  );
  await fireEvent.press(screen.getByTestId('lg6.sheet.confirm'));
  expect(setSensitive).toHaveBeenCalledWith('faith', false);
  expect(
    await screen.findByText('Taken off your profile; deleted by 31 January 2027.'),
  ).toBeOnTheScreen();
  expect(screen.getByTestId('lg6.faith')).toHaveProp('value', false);
});

test('a refused change is said in the sheet and the switch does not move', async () => {
  consents.mockResolvedValue(page());
  setSensitive.mockRejectedValue(
    new AppError({
      reason: 'rate_limited',
      status: 429,
      requestId: 'r',
      retry: 'later',
      fields: [],
      upsell: null,
      until: null,
      retryAfterSeconds: 30,
    } as never),
  );
  await show();
  await fireEvent(await screen.findByTestId('lg6.faith'), 'valueChange', true);
  await fireEvent.press(screen.getByTestId('lg6.sheet.confirm'));
  expect(await screen.findByTestId('lg6.sheet.error')).toBeOnTheScreen();
  expect(screen.getByTestId('lg6.faith')).toHaveProp('value', false);
});

test('offline: the switches cannot change', async () => {
  useNetworkStore.setState({ online: false });
  consents.mockResolvedValue(page());
  await show();
  expect(await screen.findByTestId('lg6.genotype')).toHaveProp('disabled', true);
  expect(screen.getByTestId('lg6.faith')).toHaveProp('disabled', true);
});

test('the history, newest first, in words, paged with "Show more"', async () => {
  consents
    .mockResolvedValueOnce(
      page({
        items: [item('1', 'terms', 'granted'), item('2', 'genotype', 'withdrawn')],
        next_cursor: 'c2',
        has_more: true,
      } as never),
    )
    .mockResolvedValueOnce(page({ items: [item('3', 'privacy', 'granted')] } as never));
  await show();
  expect(
    await screen.findByTestId('lg6.history.0190f0f0-0000-7000-8000-000000000001'),
  ).toHaveTextContent(/TermsGiven · version 3\.1 · 20 December 2026/);
  expect(screen.getByTestId('lg6.history.0190f0f0-0000-7000-8000-000000000002')).toHaveTextContent(
    /GenotypeWithdrawn/,
  );
  await fireEvent.press(screen.getByTestId('lg6.history.more'));
  expect(
    await screen.findByTestId('lg6.history.0190f0f0-0000-7000-8000-000000000003'),
  ).toHaveTextContent(/Privacy Policy/);
  expect(consents).toHaveBeenLastCalledWith('c2');
  expect(screen.queryByTestId('lg6.history.more')).toBeNull();
});

test('every consent kind the API can send has a label', () => {
  const t = createTranslator('en');
  for (const kind of CONSENT_RECORD_KINDS) {
    expect(t(`lg6.kind.${kind}` as MessageKey)).not.toBe(`lg6.kind.${kind}`);
  }
});
