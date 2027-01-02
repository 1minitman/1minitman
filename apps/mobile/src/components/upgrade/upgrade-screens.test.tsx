import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import PlanActive from '@/app/upgrade/active';
import International from '@/app/upgrade/international';
import SafetyBriefing from '@/app/upgrade/safety-briefing';
import { PlanActivation } from '@/components/upgrade/plan-activation';
import { chatsCalls } from '@/lib/chats';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { react } from '@/lib/discovery';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { ENTITLEMENTS_KEY, profileCalls, type MeEntitlements } from '@/lib/profile';
import { settingsCalls } from '@/lib/settings';
import { upgradeCalls, type PendingActionSummary, type UpgradeView } from '@/lib/upgrade';

// MOD-10-MOB-02 (P-0915, P-0917): P6, GD6, GD3, GD2 and the watcher that opens P6/GD6, against a stand-in API.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
let mockParams: { plan?: string; flow?: string } = {};
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('@/lib/upgrade', () => ({
  ...jest.requireActual('@/lib/upgrade'),
  upgradeCalls: {
    view: jest.fn(),
    acknowledgeBriefing: jest.fn(),
    international: jest.fn(),
    saveInternational: jest.fn(),
  },
}));
jest.mock('@/lib/chats', () => ({
  ...jest.requireActual('@/lib/chats'),
  chatsCalls: { conversations: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { me: jest.fn() },
}));
jest.mock('@/lib/discovery', () => ({
  ...jest.requireActual('@/lib/discovery'),
  react: jest.fn(),
}));

const view = jest.mocked(upgradeCalls.view);
const ack = jest.mocked(upgradeCalls.acknowledgeBriefing);
const savedIntl = jest.mocked(upgradeCalls.international);
const saveIntl = jest.mocked(upgradeCalls.saveInternational);
const conversations = jest.mocked(chatsCalls.conversations);
const entitlements = jest.mocked(profileCalls.entitlements);
const reactTo = jest.mocked(react);
const AT = '2026-12-23T10:00:00.000Z';
const TARGET = '0190f0f0-0000-7000-8000-0000000000b1';
const CONVERSATION = '0190f0f0-0000-7000-8000-0000000000c1';

const problem = (reason: string, status: number) =>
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
const action = (extra: Partial<PendingActionSummary>): PendingActionSummary => ({
  kind: 'open_chat',
  gate: 'premium',
  target_user_id: TARGET,
  target_ref: null,
  created_at: AT,
  expires_at: AT,
  ...extra,
});
const held = (plan: 'premium' | 'gold', pending: PendingActionSummary | null): UpgradeView => ({
  plan,
  held: true,
  steps: [],
  next: null,
  pending_action: pending,
  // P-0926: the plan's photo and clip slots, as seeded.
  media_limits: plan === 'premium' ? { photos: 6, clips: 3 } : { photos: 20, clips: 10 },
});
const plan = (
  name: MeEntitlements['plan'],
  values: MeEntitlements['entitlements'] = {},
): MeEntitlements => ({
  role: name === 'free' ? 'ACTIVE' : name === 'premium' ? 'CLASSIC' : 'SUPER',
  plan: name,
  is_verified: true,
  is_restricted: false,
  entitlements: values,
});
const country = (iso2: string, allows: boolean, launch: boolean) => ({
  iso2,
  name_key: `country.${iso2}`,
  dial_code: '+1',
  default_locale: 'en' as const,
  emergency_number: null,
  emergency_number_verified: false,
  allows_international: allows,
  is_launch_market: launch,
  default_market_status: null,
});
const row = (nickname: string | null) => ({
  conversation_id: CONVERSATION,
  other_user_id: TARGET,
  other_nickname: nickname,
});

const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const show = async (ui: ReactElement) => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
  await flush();
};

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = { plan: 'premium' };
  useNetworkStore.setState({ online: true });
  useConfigStore.setState({ config: CONFIG() });
  entitlements.mockResolvedValue(plan('premium', { 'chat.open_conversations': 20 }));
  conversations.mockResolvedValue({ items: [row('Zara')], next_cursor: null } as never);
  reactTo.mockResolvedValue({ sent: true, result: { reaction_id: 'r', replayed: false } });
});

describe('P6 Premium is active', () => {
  it('opens the chat the member paid for, with no count that could be wrong', async () => {
    view.mockResolvedValue(held('premium', action({ kind: 'keep_talking' })));
    await show(<PlanActive />);
    expect(view).toHaveBeenCalledWith('premium');
    expect(screen.getByTestId('screen.P6')).toBeOnTheScreen();
    expect(screen.getByText('Your Premium plan is active')).toBeOnTheScreen();
    expect(screen.getByTestId('p6.chatOpen')).toHaveTextContent('Your chat with Zara is open');
    expect(screen.getByTestId('p6.upTo')).toHaveTextContent('Up to 20 conversations');
    await fireEvent.press(screen.getByTestId('p6.continue'));
    expect(mockRouter.replace).toHaveBeenCalledWith(`/chat/${CONVERSATION}`);
  });

  it('a hidden name and no limit: the plain line, no count; not in the list: to D8', async () => {
    entitlements.mockResolvedValue(plan('premium', { 'chat.open_conversations': null }));
    conversations.mockResolvedValue({ items: [], next_cursor: null } as never);
    view.mockResolvedValue(held('premium', action({ kind: 'open_chat' })));
    await show(<PlanActive />);
    expect(screen.getByTestId('p6.chatOpen')).toHaveTextContent('Your chat is open');
    expect(screen.queryByTestId('p6.upTo')).toBeNull();
    await fireEvent.press(screen.getByTestId('p6.continue'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/(tabs)/chats');
  });

  it('a like is sent again once; refused, it is dropped with a neutral line', async () => {
    reactTo.mockRejectedValue(problem('not_found', 404));
    view.mockResolvedValue(held('premium', action({ kind: 'like' })));
    await show(<PlanActive />);
    expect(reactTo).toHaveBeenCalledTimes(1);
    expect(reactTo).toHaveBeenCalledWith({ user_id: TARGET }, 'like', 'for_you');
    expect(screen.getByTestId('upgrade.active.reaction')).toHaveTextContent(
      "That spec isn't available any more.",
    );
    expect(screen.queryByText(/block/i)).toBeNull();
  });

  it('a somewhat on its way; a profile opens D4', async () => {
    view.mockResolvedValue(held('premium', action({ kind: 'somewhat' })));
    await show(<PlanActive />);
    expect(reactTo).toHaveBeenCalledWith({ user_id: TARGET }, 'somewhat', 'for_you');
    expect(screen.getByTestId('upgrade.active.reaction')).toHaveTextContent(
      'Your somewhat is on its way.',
    );
    await screen.unmount();
    view.mockResolvedValue(held('premium', action({ kind: 'open_profile' })));
    await show(<PlanActive />);
    await fireEvent.press(screen.getByTestId('upgrade.active.continue'));
    expect(mockRouter.replace).toHaveBeenCalledWith(`/spec/${TARGET}`);
  });

  it('with no pending action, the plain "your plan is active"; not held yet says so', async () => {
    view.mockResolvedValue(held('premium', null));
    await show(<PlanActive />);
    await fireEvent.press(screen.getByTestId('upgrade.active.continue'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/(tabs)/specs');
    expect(reactTo).not.toHaveBeenCalled();
    await screen.unmount();
    view.mockResolvedValue({ ...held('premium', action({})), held: false });
    await show(<PlanActive />);
    expect(screen.getByTestId('upgrade.active.notYet')).toBeOnTheScreen();
    expect(conversations).not.toHaveBeenCalled();
  });

  it('names the plan only once the server says it is held, whatever the route says (P-1457)', async () => {
    mockParams.plan = 'gold';
    view.mockResolvedValue({ ...held('gold', null), held: false });
    await show(<PlanActive />);
    expect(await screen.findByTestId('upgrade.active.notYet')).toBeOnTheScreen();
    expect(screen.queryByText('Your Gold plan is active')).toBeNull();
  });

  it('the action is read once: a refused read says why and is not read again', async () => {
    view.mockRejectedValue(problem('dependency_unavailable', 503));
    await show(<PlanActive />);
    expect(screen.getByTestId('upgrade.active.error')).toBeOnTheScreen();
    expect(view).toHaveBeenCalledTimes(1);
  });

  // P-1013 (TRX-789) M20: P6 offers Retry after a refused read (which delivered nothing).
  it('a refused read offers Retry, which reads once more', async () => {
    view.mockRejectedValueOnce(problem('dependency_unavailable', 503));
    view.mockResolvedValueOnce(held('premium', null));
    await show(<PlanActive />);
    await fireEvent.press(screen.getByTestId('upgrade.active.retry'));
    await flush();
    expect(view).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('upgrade.active.error')).toBeNull();
    expect(screen.getByTestId('upgrade.active.continue')).toBeOnTheScreen();
  });
});

describe('GD6 Gold is active', () => {
  beforeEach(() => {
    mockParams = { plan: 'gold' };
    entitlements.mockResolvedValue(plan('gold', { 'direct_specs.per_week': 20 }));
  });

  it('at launch: "Opening soon" with no Explore, and the Direct Specs a week', async () => {
    useConfigStore.setState({
      config: CONFIG({ countries: [country('NG', true, true), country('GH', true, false)] }),
    });
    view.mockResolvedValue(
      held('gold', action({ kind: 'go_international', target_user_id: null })),
    );
    await show(<PlanActive />);
    expect(view).toHaveBeenCalledWith('gold');
    expect(screen.getByTestId('screen.GD6')).toBeOnTheScreen();
    expect(screen.getByTestId('gd6.openingSoon')).toBeOnTheScreen();
    expect(screen.queryByTestId('gd6.explore')).toBeNull();
    expect(screen.getByTestId('gd6.directSpecs')).toHaveTextContent(
      'Send a Direct Spec · 20 this week',
    );
  });

  it('with two open countries, Explore opens D1 on International', async () => {
    useConfigStore.setState({
      config: CONFIG({ countries: [country('NG', true, true), country('GH', true, true)] }),
    });
    view.mockResolvedValue(held('gold', null));
    await show(<PlanActive />);
    await fireEvent.press(screen.getByTestId('gd6.explore'));
    expect(mockRouter.replace).toHaveBeenCalledWith('/(tabs)/specs?tab=international');
  });

  it('a Direct Spec the member chose before paying opens its screen', async () => {
    view.mockResolvedValue(held('gold', action({ kind: 'direct_spec', gate: 'gold' })));
    await show(<PlanActive />);
    await fireEvent.press(screen.getByTestId('upgrade.active.continue'));
    expect(mockRouter.replace).toHaveBeenCalledWith(`/direct-spec/${TARGET}`);
  });
});

describe('GD3 the safety briefing', () => {
  const next = () => fireEvent.press(screen.getByTestId('gd3.next'));

  it('the tick stays locked until all four cards are viewed; Confirm sends them', async () => {
    ack.mockResolvedValue({
      briefing_version: 1,
      cards_viewed: [1, 2, 3, 4],
      acknowledged_at: AT,
      expires_at: '2027-06-23T10:00:00.000Z',
    });
    await show(<SafetyBriefing />);
    expect(screen.getByTestId('gd3.card.1')).toHaveTextContent(/Card 1 of 4/);
    expect(screen.getByTestId('gd3.tick')).toBeDisabled();
    await next();
    await next();
    expect(screen.getByTestId('gd3.tick')).toBeDisabled();
    expect(screen.getByTestId('gd3.locked')).toBeOnTheScreen();
    await next();
    expect(screen.getByTestId('gd3.card.4')).toBeOnTheScreen();
    expect(screen.getByTestId('gd3.next')).toBeDisabled();
    expect(screen.queryByTestId('gd3.locked')).toBeNull();
    expect(screen.getByTestId('gd3.confirm')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('gd3.tick'));
    await fireEvent.press(screen.getByTestId('gd3.confirm'));
    await flush();
    expect(ack).toHaveBeenCalledWith([1, 2, 3, 4]);
    expect(screen.getByTestId('gd3.done')).toHaveTextContent(/after 23 June 2027/);
  });

  it('in the Gold flow, Continue after the acknowledgement goes on to GD4; outside it, back (P-1435)', async () => {
    ack.mockResolvedValue({
      briefing_version: 1,
      cards_viewed: [1, 2, 3, 4],
      acknowledged_at: AT,
      expires_at: '2027-06-23T10:00:00.000Z',
    });
    mockParams = { flow: 'gold' };
    entitlements.mockResolvedValue(plan('premium', {}));
    view.mockResolvedValue({
      held: false,
      steps: [
        { step: 'international', done: true },
        { step: 'safety_briefing', done: true },
        { step: 'media', done: false },
        { step: 'pay', done: false },
      ],
    } as never);
    await show(<SafetyBriefing />);
    for (let i = 0; i < 3; i += 1) await next();
    await fireEvent.press(screen.getByTestId('gd3.tick'));
    await fireEvent.press(screen.getByTestId('gd3.confirm'));
    await flush();
    await fireEvent.press(screen.getByTestId('gd3.close'));
    await flush();
    expect(mockRouter.replace).toHaveBeenCalledWith('/upgrade/media?plan=gold&flow=gold');
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it('back is not a way round: three cards viewed keep the tick locked', async () => {
    await show(<SafetyBriefing />);
    await next();
    await next();
    await fireEvent.press(screen.getByTestId('gd3.back'));
    expect(screen.getByTestId('gd3.card.2')).toBeOnTheScreen();
    expect(screen.getByTestId('gd3.tick')).toBeDisabled();
  });

  it('a refusal says why and stays; offline, Confirm is off', async () => {
    ack.mockRejectedValue(problem('dependency_unavailable', 503));
    await show(<SafetyBriefing />);
    for (let i = 0; i < 3; i += 1) await next();
    await fireEvent.press(screen.getByTestId('gd3.tick'));
    await fireEvent.press(screen.getByTestId('gd3.confirm'));
    await flush();
    expect(screen.getByTestId('gd3.error')).toBeOnTheScreen();
    expect(screen.queryByTestId('gd3.done')).toBeNull();
    await act(() => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('gd3.confirm')).toBeDisabled();
  });
});

describe('GD2 where should we look', () => {
  const countries = [
    country('NG', true, true),
    country('GH', true, false),
    country('KE', false, false),
    country('ZA', true, true),
    country('FR', true, true),
  ];
  beforeEach(() => {
    // A member from a country that is not in the list.
    jest.mocked(settingsCalls.me).mockResolvedValue({ country: 'US' } as never);
    useConfigStore.setState({ config: CONFIG({ countries }) });
    entitlements.mockResolvedValue(plan('gold', { 'discovery.international_countries': 2 }));
    savedIntl.mockResolvedValue({ countries: ['ZA'] });
    saveIntl.mockImplementation(async (list) => ({ countries: [...list] }));
  });
  const box = (iso2: string) => screen.getByTestId(`gd2.country.${iso2}`);

  it('shows no country until the member is read, so the own country never flashes (P-0941)', async () => {
    let answer: (me: unknown) => void = () => undefined;
    jest.mocked(settingsCalls.me).mockReturnValue(new Promise((r) => (answer = r)) as never);
    await show(<International />);
    expect(screen.getByTestId('gd2.loading')).toBeOnTheScreen();
    expect(screen.queryByTestId('gd2.country.NG')).toBeNull();
    await act(async () => answer({ country: 'NG' }));
    await flush();
    expect(screen.queryByTestId('gd2.country.NG')).toBeNull();
    expect(screen.getByTestId('gd2.country.ZA')).toBeOnTheScreen();
  });

  it('a failed read of the member offers a retry and nothing to save', async () => {
    jest.mocked(settingsCalls.me).mockRejectedValueOnce(problem('dependency_unavailable', 503));
    await show(<International />);
    expect(screen.getByTestId('gd2.loadError')).toBeOnTheScreen();
    expect(screen.queryByTestId('gd2.save')).toBeNull();
    await fireEvent.press(screen.getByTestId('gd2.retry'));
    await flush();
    expect(screen.getByTestId('gd2.country.NG')).toBeOnTheScreen();
  });

  it("never lists the member's own country; with nothing else open, nothing to save", async () => {
    jest.mocked(settingsCalls.me).mockResolvedValue({ country: 'GH' } as never);
    await show(<International />);
    expect(screen.getByTestId('gd2.country.NG')).toBeOnTheScreen();
    expect(screen.queryByTestId('gd2.country.GH')).toBeNull();
    await screen.unmount();
    jest.mocked(settingsCalls.me).mockResolvedValue({ country: 'NG' } as never);
    useConfigStore.setState({ config: CONFIG({ countries: [country('NG', true, true)] }) });
    await show(<International />);
    expect(screen.getByTestId('gd2.none')).toHaveTextContent('No other countries are open yet.');
    expect(screen.queryByTestId('gd2.save')).toBeNull();
    expect(screen.queryByTestId('gd2.country.NG')).toBeNull();
  });

  it('lists only countries that take international members; not yet open is "Opening soon"', async () => {
    await show(<International />);
    expect(box('NG')).toBeOnTheScreen();
    expect(box('ZA')).toBeOnTheScreen();
    expect(screen.queryByTestId('gd2.country.KE')).toBeNull();
    expect(box('GH')).toBeDisabled();
    expect(screen.getByTestId('gd2.soon.GH')).toHaveTextContent('Opening soon');
    expect(screen.queryByTestId('gd2.soon.NG')).toBeNull();
  });

  it('starts from the saved countries; nothing to save until a change', async () => {
    await show(<International />);
    expect(savedIntl).toHaveBeenCalled();
    expect(box('ZA')).toBeChecked();
    expect(box('NG')).not.toBeChecked();
    expect(screen.getByTestId('gd2.save')).toBeDisabled();
  });

  it("a Premium member in the Gold flow gets the flow's ceiling, not Premium's 0 (P-0947)", async () => {
    entitlements.mockResolvedValue(plan('premium', { 'discovery.international_countries': 0 }));
    await show(<International />);
    expect(screen.getByTestId('gd2.limit')).toHaveTextContent(/Choose up to 5 countries/);
    expect(screen.getByTestId('gd2.country.NG')).not.toBeDisabled();
  });

  it('in the Gold flow, Save goes on to GD3; unchanged, Continue goes on without saving (P-1435)', async () => {
    mockParams = { flow: 'gold' };
    entitlements.mockResolvedValue(plan('premium', { 'discovery.international_countries': 0 }));
    view.mockResolvedValue({
      held: false,
      steps: [
        { step: 'international', done: true },
        { step: 'safety_briefing', done: false },
        { step: 'media', done: false },
        { step: 'pay', done: false },
      ],
    } as never);
    await show(<International />);
    expect(screen.getByTestId('gd2.save')).toHaveTextContent('Continue');
    await fireEvent.press(screen.getByTestId('gd2.save'));
    await flush();
    expect(saveIntl).not.toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenLastCalledWith('/upgrade/safety-briefing?flow=gold');
    await fireEvent.press(box('NG'));
    await fireEvent.press(screen.getByTestId('gd2.save'));
    await flush();
    expect(saveIntl).toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenLastCalledWith('/upgrade/safety-briefing?flow=gold');
  });

  it('in the Gold flow with no other country open, Continue still goes on to GD3 (P-1435)', async () => {
    useConfigStore.setState({ config: CONFIG({ countries: [country('NG', true, true)] }) });
    jest.mocked(settingsCalls.me).mockResolvedValue({ country: 'NG' } as never);
    mockParams = { flow: 'gold' };
    entitlements.mockResolvedValue(plan('premium', { 'discovery.international_countries': 0 }));
    view.mockResolvedValue({
      held: false,
      steps: [
        { step: 'international', done: false },
        { step: 'safety_briefing', done: false },
        { step: 'pay', done: false },
      ],
    } as never);
    await show(<International />);
    expect(screen.getByTestId('gd2.none')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('gd2.continue'));
    await flush();
    expect(mockRouter.replace).toHaveBeenCalledWith('/upgrade/safety-briefing?flow=gold');
  });

  it('outside a flow, no other country open: the line alone, nothing to press', async () => {
    useConfigStore.setState({ config: CONFIG({ countries: [country('NG', true, true)] }) });
    jest.mocked(settingsCalls.me).mockResolvedValue({ country: 'NG' } as never);
    await show(<International />);
    expect(screen.getByTestId('gd2.none')).toBeOnTheScreen();
    expect(screen.queryByTestId('gd2.continue')).toBeNull();
  });

  it("holds Gold's limit; Save keeps the saved country and sends the order shown", async () => {
    await show(<International />);
    expect(screen.getByTestId('gd2.limit')).toHaveTextContent(/Choose up to 2 countries/);
    await fireEvent.press(box('NG'));
    expect(box('FR')).toBeDisabled();
    await fireEvent.press(box('FR'));
    expect(box('FR')).not.toBeChecked();
    await fireEvent.press(screen.getByTestId('gd2.save'));
    await flush();
    expect(saveIntl).toHaveBeenCalledWith(['NG', 'ZA']);
    expect(screen.getByTestId('gd2.saved')).toBeOnTheScreen();
    expect(screen.getByTestId('gd2.save')).toBeDisabled();
  });

  it('a saved country that is not open now neither counts nor is sent', async () => {
    savedIntl.mockResolvedValue({ countries: ['GH', 'ZA'] });
    await show(<International />);
    expect(box('GH')).not.toBeChecked();
    expect(box('GH')).toBeDisabled();
    await fireEvent.press(box('NG'));
    await fireEvent.press(screen.getByTestId('gd2.save'));
    await flush();
    expect(saveIntl).toHaveBeenCalledWith(['NG', 'ZA']);
  });

  it('a failed read offers a retry and nothing to save over; a refused save says why', async () => {
    savedIntl.mockRejectedValueOnce(problem('dependency_unavailable', 503));
    await show(<International />);
    expect(screen.getByTestId('gd2.loadError')).toBeOnTheScreen();
    expect(screen.queryByTestId('gd2.save')).toBeNull();
    await fireEvent.press(screen.getByTestId('gd2.retry'));
    await flush();
    saveIntl.mockRejectedValueOnce(problem('validation', 422));
    await fireEvent.press(box('NG'));
    await fireEvent.press(screen.getByTestId('gd2.save'));
    await flush();
    expect(screen.getByTestId('gd2.error')).toBeOnTheScreen();
    await act(() => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('gd2.save')).toBeDisabled();
  });
});

describe('the watcher that opens P6 and GD6', () => {
  const watch = async (first: MeEntitlements | undefined) => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
    if (first) client.setQueryData(ENTITLEMENTS_KEY, first);
    await render(
      <QueryClientProvider client={client}>
        <PlanActivation />
      </QueryClientProvider>,
    );
  };
  const become = (next: MeEntitlements) =>
    act(() => {
      client.setQueryData(ENTITLEMENTS_KEY, next);
    });

  it('a rise to Premium, then to Gold, opens each once', async () => {
    await watch(plan('free'));
    expect(mockRouter.push).not.toHaveBeenCalled();
    await become(plan('premium'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/upgrade/active?plan=premium');
    await become(plan('premium'));
    expect(mockRouter.push).toHaveBeenCalledTimes(1);
    await become(plan('gold'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/upgrade/active?plan=gold');
  });

  it('the first reading is a baseline; a step down or a sign-out opens nothing', async () => {
    await watch(undefined);
    await become(plan('gold'));
    expect(mockRouter.push).not.toHaveBeenCalled();
    await become(plan('free'));
    await act(() => {
      client.removeQueries({ queryKey: ENTITLEMENTS_KEY });
    });
    await become(plan('gold'));
    expect(mockRouter.push).not.toHaveBeenCalled();
  });
});
