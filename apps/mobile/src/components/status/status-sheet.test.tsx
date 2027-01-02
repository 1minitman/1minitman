import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import Status from '@/app/status';
import { AppError } from '@/lib/errors';
import { profileCalls } from '@/lib/profile';
import { settingsCalls, type Me } from '@/lib/settings';
import { saveStatus } from '@/lib/status';
import { StatusChip } from './status-chip';

// D2 and its chip (P-0716), with mocked calls.
const mockRouter = { push: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  Stack: { Screen: () => null },
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { me: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
jest.mock('@/lib/status', () => ({
  ...jest.requireActual('@/lib/status'),
  saveStatus: jest.fn(async () => ({ sent: {} })),
}));

const me = jest.mocked(settingsCalls.me);
const entitlements = jest.mocked(profileCalls.entitlements);
const save = jest.mocked(saveStatus);
const meWith = (presence: string, note: string | null) =>
  ({ id: 'm', presence_pref: presence, status_note: note }) as unknown as Me;
const plan = (invisible: boolean) =>
  ({ entitlements: invisible ? { 'presence.invisible': true } : {} }) as never;
const refusal = (fields: AppError['fields'], reason = 'validation', status = 422) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'never',
    fields,
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const show = async (node: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
};
const checked = (id: string) => screen.getByTestId(id).props.accessibilityState?.checked;
const press = (id: string) => act(async () => fireEvent.press(screen.getByTestId(id)));

beforeEach(() => {
  jest.clearAllMocks();
  me.mockResolvedValue(meWith('away', 'Back at 6'));
  entitlements.mockResolvedValue(plan(false));
});

test('shows the saved presence and note; Invisible is locked without Gold', async () => {
  await show(<Status />);
  expect(await screen.findByDisplayValue('Back at 6')).toBeOnTheScreen();
  expect(checked('status.presence.away')).toBe(true);
  expect(await screen.findByTestId('status.invisible.locked')).toHaveTextContent('Needs Gold');
  expect(screen.getByTestId('status.presence.invisible').props.accessibilityState).toMatchObject({
    disabled: true,
  });
  await press('status.presence.invisible');
  expect(checked('status.presence.invisible')).toBe(false);
  // P-1436: the lock offers Gold.
  await press('status.invisible.upsell');
  expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/plans?plan=gold');
});

test('with Gold, Invisible can be chosen and saved, with the trimmed note', async () => {
  entitlements.mockResolvedValue(plan(true));
  await show(<Status />);
  await screen.findByDisplayValue('Back at 6');
  await screen.findByTestId('status.presence.invisible');
  expect(screen.queryByTestId('status.invisible.locked')).toBeNull();
  await press('status.presence.invisible');
  await act(async () => fireEvent.changeText(screen.getByTestId('status.note'), '  Reading  '));
  await press('status.save');
  expect(save).toHaveBeenCalledWith('invisible', 'Reading');
  expect(mockRouter.back).toHaveBeenCalled();
});

test('an empty note is sent as null', async () => {
  await show(<Status />);
  await screen.findByDisplayValue('Back at 6');
  await act(async () => fireEvent.changeText(screen.getByTestId('status.note'), '   '));
  await press('status.save');
  expect(save).toHaveBeenCalledWith('away', null);
});

test('a note over 40 cannot be saved', async () => {
  await show(<Status />);
  await screen.findByDisplayValue('Back at 6');
  await act(async () => fireEvent.changeText(screen.getByTestId('status.note'), 'x'.repeat(41)));
  expect(screen.getByTestId('status.save').props.accessibilityState?.disabled).toBe(true);
  expect(screen.getByText(/at most 40/)).toBeOnTheScreen();
});

test("the API's contact-detail refusal shows on the sheet, which stays open", async () => {
  save.mockRejectedValueOnce(
    refusal([{ path: 'note', code: 'contact_details', message: 'contact details' }]),
  );
  await show(<Status />);
  await screen.findByDisplayValue('Back at 6');
  await press('status.save');
  expect(screen.getByTestId('status.error')).toHaveTextContent(
    'Remove contact details from Status note.',
  );
  expect(mockRouter.back).not.toHaveBeenCalled();
});

test('the chip shows the presence and opens D2', async () => {
  await show(<StatusChip />);
  expect(await screen.findByTestId('status.chip')).toHaveTextContent('Away');
  await press('status.chip');
  expect(mockRouter.push).toHaveBeenCalledWith('/status');
});
