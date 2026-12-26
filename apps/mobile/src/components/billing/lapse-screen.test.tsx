import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Linking } from 'react-native';
import LapseChoices from '@/app/billing/lapse';
import { billingCalls } from '@/lib/billing';
import { billing, subscription } from '@/lib/billing.test-support';
import { chatsCalls } from '@/lib/chats';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { AppError } from '@/lib/errors';
import { lapseCalls } from '@/lib/lapse';
import { chat, lapse, slot } from '@/lib/lapse.test-support';
import { useNetworkStore } from '@/lib/network';
import { settingsCalls } from '@/lib/settings';
import { useFlagsStore } from '@/stores/flags';

// MOD-10-MOB-04 (P-0898): BL6 against a stand-in API.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('@/lib/lapse', () => ({
  ...jest.requireActual('@/lib/lapse'),
  lapseCalls: { view: jest.fn(), save: jest.fn() },
}));
jest.mock('@/lib/billing', () => ({
  ...jest.requireActual('@/lib/billing'),
  billingCalls: { billing: jest.fn() },
}));
jest.mock('@/lib/chats', () => ({
  ...jest.requireActual('@/lib/chats'),
  chatsCalls: { conversations: jest.fn() },
}));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { me: jest.fn() },
}));

const view = jest.mocked(lapseCalls.view);
const save = jest.mocked(lapseCalls.save);
const MEDIA = [slot(1, { is_main: true }), slot(2), slot(3), slot(4, { kind: 'clip' })];
const problem = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'r',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const show = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(
    <QueryClientProvider client={client}>
      <LapseChoices />
    </QueryClientProvider>,
  );
  await flush();
};
const checked = (testID: string) => screen.getByTestId(testID).props.accessibilityState.checked;

afterEach(() => client?.clear());
beforeEach(() => {
  // P-1110: these tests describe the link-out allowed; the flag-off state has its own tests.
  useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': true });
  jest.clearAllMocks();
  useNetworkStore.setState({ online: true });
  view.mockResolvedValue(lapse());
  useConfigStore.setState({ config: null });
  jest.mocked(billingCalls.billing).mockResolvedValue(billing());
  jest.mocked(settingsCalls.me).mockResolvedValue({ media: MEDIA } as never);
  jest.mocked(chatsCalls.conversations).mockResolvedValue({
    items: [chat(1), chat(2), chat(3)],
    next_cursor: null,
    has_more: false,
  } as never);
});

describe('BL6 what to keep', () => {
  it('when it ends; the defaults ticked; the main photo locked; counts against the limits', async () => {
    await show();
    expect(screen.getByTestId('screen.BL6')).toHaveTextContent(
      /Your plan ends on 30 December 2026/,
    );
    expect(screen.getByTestId('bl6.defaults')).toBeOnTheScreen();
    const main = screen.getByTestId(`bl6.media.${slot(1).media_id}`);
    expect(main.props.accessibilityState).toEqual({ checked: true, disabled: true });
    expect(main.props.accessibilityLabel).toBe('Photo 1, main photo, always kept');
    expect(checked(`bl6.media.${slot(2).media_id}`)).toBe(true);
    expect(checked(`bl6.media.${slot(3).media_id}`)).toBe(false);
    expect(checked(`bl6.media.${slot(4).media_id}`)).toBe(true);
    expect(screen.getByTestId('bl6.count.photos')).toHaveTextContent('2 of 2 photos');
    expect(screen.getByTestId('bl6.count.clips')).toHaveTextContent('1 of 1 clips');
    expect(screen.getByTestId('bl6.count.conversations')).toHaveTextContent('2 of 2 chats');
    expect(checked(`bl6.conversation.${chat(3).conversation_id}`)).toBe(false);
  });

  it('over a limit: says so and cannot save; back within it saves what is ticked', async () => {
    save.mockResolvedValue({
      ...lapse(),
      kept_media_ids: [],
      kept_conversation_ids: [],
      hide_until: '2027-01-29T12:00:00.000Z',
      saved_at: '2026-12-23T12:00:00.000Z',
    } as never);
    await show();
    await fireEvent.press(screen.getByTestId(`bl6.media.${slot(3).media_id}`));
    expect(screen.getByTestId('bl6.over')).toBeOnTheScreen();
    expect(screen.getByTestId('bl6.save')).toBeDisabled();
    await fireEvent.press(screen.getByTestId(`bl6.media.${slot(2).media_id}`));
    await fireEvent.press(screen.getByTestId(`bl6.conversation.${chat(1).conversation_id}`));
    await fireEvent.press(screen.getByTestId(`bl6.conversation.${chat(3).conversation_id}`));
    expect(screen.queryByTestId('bl6.over')).toBeNull();
    await fireEvent.press(screen.getByTestId('bl6.save'));
    await flush();
    expect(save).toHaveBeenCalledWith(
      [slot(1).media_id, slot(4).media_id, slot(3).media_id],
      [chat(2).conversation_id, chat(3).conversation_id],
    );
    expect(screen.getByTestId('bl6.saved')).toHaveTextContent(
      'Saved. Anything not kept is hidden until 29 January 2027, then deleted.',
    );
  });

  it('a saved choice opens as saved, without the defaults line', async () => {
    view.mockResolvedValue(
      lapse({
        choice: {
          subscription_id: lapse().subscription_id,
          to_role: 'ACTIVE',
          kept_media_ids: [slot(1).media_id, slot(3).media_id],
          kept_conversation_ids: [chat(3).conversation_id],
          hide_until: '2027-01-29T12:00:00.000Z',
          saved_at: '2026-12-23T12:00:00.000Z',
        },
      }),
    );
    await show();
    expect(screen.queryByTestId('bl6.defaults')).toBeNull();
    expect(checked(`bl6.media.${slot(3).media_id}`)).toBe(true);
    expect(checked(`bl6.media.${slot(2).media_id}`)).toBe(false);
    expect(checked(`bl6.conversation.${chat(3).conversation_id}`)).toBe(true);
  });

  it('no lapse coming: nothing to choose; a failed read says why with Retry; a refused save says why', async () => {
    view.mockRejectedValueOnce(problem('illegal_state', 409));
    await show();
    expect(screen.getByTestId('bl6.nothing')).toBeOnTheScreen();
    await screen.unmount();
    view.mockRejectedValueOnce(problem('internal', 500));
    await show();
    await fireEvent.press(screen.getByTestId('bl6.retry'));
    await flush();
    expect(screen.getByTestId('bl6.save')).toBeOnTheScreen();
    save.mockRejectedValueOnce(problem('validation', 422));
    await fireEvent.press(screen.getByTestId('bl6.save'));
    await flush();
    expect(screen.getByTestId('bl6.failure')).toBeOnTheScreen();
  });

  it('no limit counts without a maximum; offline, Save is off', async () => {
    view.mockResolvedValue(lapse({ limits: { photos: null, clips: null, conversations: null } }));
    await show();
    expect(screen.getByTestId('bl6.count.photos')).toHaveTextContent('3 photos');
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('bl6.save')).toBeDisabled();
  });
});

describe('BL6 chats: every page, and a failed read (P-1011, M19)', () => {
  it('chats past the first page are offered too', async () => {
    jest
      .mocked(chatsCalls.conversations)
      .mockResolvedValueOnce({
        items: [chat(1), chat(2)],
        next_cursor: 'c2',
        has_more: true,
      } as never)
      .mockResolvedValueOnce({ items: [chat(3)], next_cursor: null, has_more: false } as never);
    await show();
    expect(chatsCalls.conversations).toHaveBeenNthCalledWith(1, undefined);
    expect(chatsCalls.conversations).toHaveBeenNthCalledWith(2, 'c2');
    // The third chat (page two) is there to keep.
    expect(screen.getByTestId(`bl6.conversation.${chat(3).conversation_id}`)).toBeOnTheScreen();
  });

  it('a failed chats read says why with Retry, and offers no Save', async () => {
    jest.mocked(chatsCalls.conversations).mockRejectedValueOnce(problem('rate_limited', 429));
    await show();
    expect(screen.getByTestId('bl6.chats.error')).toBeOnTheScreen();
    expect(screen.queryByTestId('bl6.save')).toBeNull();
    await fireEvent.press(screen.getByTestId('bl6.chats.retry'));
    await flush();
    expect(screen.queryByTestId('bl6.chats.error')).toBeNull();
    expect(screen.getByTestId('bl6.count.conversations')).toBeOnTheScreen();
  });
});

describe('BL6 Renew instead (P-0934)', () => {
  const WEB = 'https://billing.example.test';
  const webPlan = () =>
    billing({
      subscription: subscription({ billed_via: 'flutterwave' }),
      store_manage_url: null,
    });

  it("opens where the plan is billed: the store's page for a store plan", async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    await show();
    await fireEvent.press(screen.getByTestId('bl6.renew'));
    expect(openURL).toHaveBeenCalledWith(billing().store_manage_url);
  });

  it('the billing web app for a web plan; hidden while it is unset or not https', async () => {
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    jest.mocked(billingCalls.billing).mockResolvedValue(webPlan());
    await show();
    expect(screen.queryByTestId('bl6.renew')).toBeNull();
    await screen.unmount();
    useConfigStore.setState({
      config: CONFIG({ config: { 'billing.web_app_url': 'http://billing.example.test' } }),
    });
    await show();
    expect(screen.queryByTestId('bl6.renew')).toBeNull();
    await screen.unmount();
    useConfigStore.setState({ config: CONFIG({ config: { 'billing.web_app_url': WEB } }) });
    await show();
    await fireEvent.press(screen.getByTestId('bl6.renew'));
    expect(openURL).toHaveBeenCalledWith(WEB);
  });

  it('with the link-out off: no Renew on the web for a web plan (P-1110)', async () => {
    useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': false });
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    jest.mocked(billingCalls.billing).mockResolvedValue(webPlan());
    useConfigStore.setState({ config: CONFIG({ config: { 'billing.web_app_url': WEB } }) });
    await show();
    expect(screen.queryByTestId('bl6.renew')).toBeNull();
    expect(openURL).not.toHaveBeenCalled();
  });
});
