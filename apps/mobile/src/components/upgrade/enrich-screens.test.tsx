import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { Linking } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import Career from '@/app/upgrade/career';
import Lifestyle from '@/app/upgrade/lifestyle';
import UpgradeMedia from '@/app/upgrade/media';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { enrichCalls } from '@/lib/enrich';
import { AppError } from '@/lib/errors';
import { filterCalls } from '@/lib/filters';
import { useNetworkStore } from '@/lib/network';
import { profileCalls, type MeEntitlements } from '@/lib/profile';
import { settingsCalls, type Me } from '@/lib/settings';
import { upgradeCalls, type UpgradeView } from '@/lib/upgrade';
import { useFlagsStore } from '@/stores/flags';

// MOD-04-MOB-04 (P-0924): P1, P2, P4 and GD4 against a stand-in API and router.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
// P-1341: no store purchase in this build unless a test says so.
const mockStoreAvailable = jest.fn(() => false);
jest.mock('@/lib/store', () => ({ storeAvailable: () => mockStoreAvailable() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { me: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn(), updateProfile: jest.fn() },
}));
jest.mock('@/lib/enrich', () => ({
  ...jest.requireActual('@/lib/enrich'),
  enrichCalls: {
    industries: jest.fn(),
    profileSets: jest.fn(),
    answers: jest.fn(),
    saveAnswers: jest.fn(),
  },
}));
jest.mock('@/lib/filters', () => ({
  ...jest.requireActual('@/lib/filters'),
  filterCalls: { languages: jest.fn(), setOptions: jest.fn() },
}));
jest.mock('@/lib/upgrade', () => ({
  ...jest.requireActual('@/lib/upgrade'),
  upgradeCalls: { view: jest.fn() },
}));
const mockStart = jest.fn();
jest.mock('@/lib/use-media-upload', () => ({
  useMediaUpload: () => ({ state: null, busy: false, start: mockStart, dismiss: jest.fn() }),
}));

const me = jest.mocked(settingsCalls.me);
const entitlements = jest.mocked(profileCalls.entitlements);
const updateProfile = jest.mocked(profileCalls.updateProfile);
const enrich = jest.mocked(enrichCalls);
const filters = jest.mocked(filterCalls);
const view = jest.mocked(upgradeCalls.view);

const PROFILE: NonNullable<Me['profile']> = {
  nickname: 'Ada',
  nickname_is_default: false,
  nickname_changed_at: null,
  nickname_next_change_at: null,
  intention: 'long_term',
  bio: null,
  height_cm: null,
  relationship_history: null,
  job_title: 'Nurse',
  employer: null,
  show_employer: false,
  industry_id: 2,
  languages: ['en'],
  profile_strength: 60,
  strength_hint: [],
  premium_sections_done: [],
  version: 3,
};
const slot = (id: string, position: number, extra: Partial<Me['media'][number]> = {}) => ({
  media_id: `0190f0f0-0000-7000-8000-00000000${id.padStart(4, '0')}`,
  kind: 'photo' as const,
  position,
  is_main: position === 1,
  status: 'active' as const,
  face_match: 'match' as const,
  moderation_status: 'approved' as const,
  hidden_reason: null,
  url: null,
  url_expires_at: null,
  ...extra,
});
const ME = {
  id: '0190f0f0-0000-7000-8000-0000000000a1',
  role: 'ACTIVE',
  plan: 'free',
  is_verified: true,
  profile: PROFILE,
  media: [slot('1', 1), slot('2', 2)],
  prompts: { count: 0, positions: [] },
} as unknown as Me;
const held = (plan: MeEntitlements['plan'], values: MeEntitlements['entitlements'] = {}) => ({
  role:
    plan === 'free'
      ? ('ACTIVE' as const)
      : plan === 'premium'
        ? ('CLASSIC' as const)
        : ('SUPER' as const),
  plan,
  is_verified: true,
  is_restricted: false,
  entitlements: values,
});
const flowView = (
  plan: 'premium' | 'gold',
  steps: UpgradeView['steps'],
  limits = { photos: 6, clips: 3 },
): UpgradeView => ({
  plan,
  held: false,
  steps,
  next: steps.find((step) => !step.done)?.step ?? null,
  pending_action: null,
  media_limits: limits,
});
const problem = (reason: string, status: number, fields: AppError['fields'] = []) =>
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

const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const show = async (ui: ReactElement) => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(
    <GestureHandlerRootView>
      <QueryClientProvider client={client}>{ui}</QueryClientProvider>
    </GestureHandlerRootView>,
  );
  await flush();
};

beforeEach(() => {
  // P-1110: these tests describe the link-out allowed; the flag-off state has its own tests.
  useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': true });
  jest.clearAllMocks();
  mockParams = {};
  useNetworkStore.setState({ online: true });
  useConfigStore.setState({
    config: CONFIG({ config: { 'billing.web_app_url': 'https://pay.example.test' } }),
  });
  me.mockResolvedValue(ME);
  entitlements.mockResolvedValue(held('free'));
  updateProfile.mockImplementation(
    async (_version, change) => ({ ...PROFILE, ...change }) as never,
  );
  enrich.industries.mockResolvedValue([
    { id: 1, slug: 'aviation', label_key: 'ind.aviation' },
    { id: 2, slug: 'agriculture', label_key: 'ind.agriculture' },
    { id: 3, slug: 'consulting', label_key: 'ind.consulting' },
  ]);
  enrich.profileSets.mockResolvedValue([
    {
      key: 'drink',
      label_key: 'opt.drink',
      question_key: 'q.drink',
      multi_select: false,
      max_select: null,
      premium_only: true,
    },
    {
      key: 'traits',
      label_key: 'opt.traits',
      question_key: 'q.traits',
      multi_select: true,
      max_select: 2,
      premium_only: false,
    },
  ]);
  enrich.answers.mockResolvedValue({ answers: { drink: ['never'] }, profile_strength: 60 });
  enrich.saveAnswers.mockImplementation(async (answers) => ({
    answers: { drink: ['never'], ...answers } as Record<string, string[]>,
    profile_strength: 65,
  }));
  filters.languages.mockResolvedValue(
    ['en', 'fr', 'yo', 'ha', 'ig', 'pcm', 'sw'].map((code) => ({
      code,
      name_key: `lang.${code}`,
      native_name: code.toUpperCase(),
      aliases: [],
      is_app_locale: false,
    })),
  );
  filters.setOptions.mockImplementation(async (key) =>
    key === 'drink'
      ? [
          {
            id: 1,
            key: 'never',
            label_key: 'opt.drink.never',
            sort: 1,
            is_prefer_not_to_say: false,
          },
          {
            id: 2,
            key: 'social',
            label_key: 'opt.drink.social',
            sort: 2,
            is_prefer_not_to_say: false,
          },
          { id: 3, key: 'pnts', label_key: 'opt.pnts', sort: 3, is_prefer_not_to_say: true },
        ]
      : [
          { id: 4, key: 'calm', label_key: 'opt.calm', sort: 1, is_prefer_not_to_say: false },
          { id: 5, key: 'bold', label_key: 'opt.bold', sort: 2, is_prefer_not_to_say: false },
          { id: 6, key: 'kind', label_key: 'opt.kind', sort: 3, is_prefer_not_to_say: false },
          { id: 7, key: 'pnts', label_key: 'opt.pnts', sort: 4, is_prefer_not_to_say: true },
        ],
  );
  view.mockResolvedValue(
    flowView('premium', [
      { step: 'lifestyle', done: false },
      { step: 'career', done: false },
      { step: 'preferences', done: true },
      { step: 'media', done: false },
      { step: 'pay', done: false },
    ]),
  );
});

describe('P2 Career', () => {
  it('saves only what changed, with the version read; from PM1 it goes back', async () => {
    mockParams = { return: 'pm1' };
    await show(<Career />);
    expect(screen.getByTestId('p2.save')).toBeDisabled();
    await fireEvent.changeText(screen.getByTestId('p2.jobTitle'), '  Pilot ');
    await fireEvent.press(screen.getByTestId('p2.industry.aviation'));
    await fireEvent(screen.getByTestId('p2.showEmployer'), 'valueChange', true);
    await fireEvent.press(screen.getByTestId('p2.save'));
    await flush();
    expect(updateProfile).toHaveBeenCalledWith(3, {
      job_title: 'Pilot',
      industry_id: 1,
      show_employer: true,
    });
    expect(view).not.toHaveBeenCalled();
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('lists the industries A–Z with a search; tapping the chosen one clears it', async () => {
    await show(<Career />);
    expect(screen.getByTestId('p2.industry.agriculture')).toBeChecked();
    await fireEvent.changeText(screen.getByTestId('p2.industry.search'), 'avi');
    expect(screen.queryByTestId('p2.industry.consulting')).toBeNull();
    expect(screen.getByTestId('p2.industry.aviation')).toBeOnTheScreen();
    await fireEvent.changeText(screen.getByTestId('p2.industry.search'), '');
    await fireEvent.press(screen.getByTestId('p2.industry.agriculture'));
    await fireEvent.press(screen.getByTestId('p2.save'));
    await flush();
    expect(updateProfile).toHaveBeenCalledWith(3, { industry_id: null });
  });

  it('contact details are refused on their field; a stale version offers Reload', async () => {
    updateProfile.mockRejectedValueOnce(
      problem('validation', 422, [
        { path: 'employer', code: 'contact_details', message: 'contact details' },
      ]),
    );
    await show(<Career />);
    await fireEvent.changeText(screen.getByTestId('p2.employer'), 'call 0803');
    await fireEvent.press(screen.getByTestId('p2.save'));
    await flush();
    expect(screen.queryByTestId('p2.error')).toBeNull();
    expect(screen.getByText('Remove contact details from Employer.')).toBeOnTheScreen();
    updateProfile.mockRejectedValueOnce(problem('precondition_failed', 412));
    await fireEvent.changeText(screen.getByTestId('p2.employer'), 'Acme');
    await fireEvent.press(screen.getByTestId('p2.save'));
    await flush();
    expect(screen.getByTestId('p2.stale')).toBeOnTheScreen();
    expect(screen.getByTestId('p2.save')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('p2.reload'));
    await flush();
    expect(me).toHaveBeenCalledTimes(2);
    expect(screen.queryByTestId('p2.stale')).toBeNull();
  });

  it('in the Premium flow, Continue goes to the next step not done, unchanged or saved', async () => {
    mockParams = { flow: 'premium' };
    await show(<Career />);
    expect(view).toHaveBeenCalledWith('premium');
    await fireEvent.press(screen.getByTestId('p2.save'));
    await flush();
    expect(updateProfile).not.toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenCalledWith('/upgrade/media?plan=premium&flow=premium');
  });

  // P-1013 (TRX-789) M20: a refused flow read says why with Retry; Continue does not go back.
  it('in the flow, a refused read of the steps says why with Retry and does not go back', async () => {
    mockParams = { flow: 'premium' };
    const steps = await view('premium');
    view.mockReset();
    view.mockRejectedValueOnce(problem('dependency_unavailable', 503)).mockResolvedValue(steps);
    await show(<Career />);
    expect(screen.getByTestId('upgrade.flow.error')).toHaveTextContent(
      "We can't reach our servers right now. Try again in a moment.",
    );
    await fireEvent.press(screen.getByTestId('p2.save'));
    await flush();
    expect(mockRouter.back).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('upgrade.flow.retry'));
    await flush();
    expect(screen.queryByTestId('upgrade.flow.error')).toBeNull();
    await fireEvent.press(screen.getByTestId('p2.save'));
    await flush();
    expect(mockRouter.replace).toHaveBeenCalledWith('/upgrade/media?plan=premium&flow=premium');
  });

  it('from PM1 inside a flow it still reads no flow and goes back', async () => {
    mockParams = { flow: 'premium', return: 'pm1' };
    await show(<Career />);
    await fireEvent.changeText(screen.getByTestId('p2.jobTitle'), 'Pilot');
    await fireEvent.press(screen.getByTestId('p2.save'));
    await flush();
    expect(view).not.toHaveBeenCalled();
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('a member who holds the plan reads no flow (that read would deliver its pending action)', async () => {
    mockParams = { flow: 'premium' };
    entitlements.mockResolvedValue(held('premium'));
    await show(<Career />);
    expect(view).not.toHaveBeenCalled();
    expect(screen.getByTestId('p2.save')).toBeDisabled();
  });

  it('offline nothing is saved', async () => {
    await show(<Career />);
    await fireEvent.changeText(screen.getByTestId('p2.jobTitle'), 'Pilot');
    await act(() => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('p2.save')).toBeDisabled();
    expect(screen.getByTestId('p2.offline')).toBeOnTheScreen();
  });
});

describe('P1 Lifestyle', () => {
  it('starts from the saved answers and sends only the questions changed', async () => {
    mockParams = { return: 'pm1' };
    await show(<Lifestyle />);
    expect(screen.getByTestId('p1.option.drink.never')).toBeChecked();
    expect(screen.getByTestId('p1.save')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('p1.option.traits.calm'));
    await fireEvent.press(screen.getByTestId('p1.option.traits.bold'));
    expect(screen.getByTestId('p1.option.traits.kind')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('p1.save'));
    await flush();
    expect(enrich.saveAnswers).toHaveBeenCalledWith({ traits: ['calm', 'bold'] });
    expect(updateProfile).not.toHaveBeenCalled();
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('"prefer not to say" stands alone and is always open', async () => {
    await show(<Lifestyle />);
    await fireEvent.press(screen.getByTestId('p1.option.traits.calm'));
    await fireEvent.press(screen.getByTestId('p1.option.traits.bold'));
    expect(screen.getByTestId('p1.option.traits.pnts')).not.toBeDisabled();
    await fireEvent.press(screen.getByTestId('p1.option.traits.pnts'));
    expect(screen.getByTestId('p1.option.traits.calm')).not.toBeChecked();
    await fireEvent.press(screen.getByTestId('p1.option.drink.social'));
    expect(screen.getByTestId('p1.option.drink.never')).not.toBeChecked();
    await fireEvent.press(screen.getByTestId('p1.save'));
    await flush();
    expect(enrich.saveAnswers).toHaveBeenCalledWith({ traits: ['pnts'], drink: ['social'] });
  });

  it('the languages spoken, at most six in the order chosen, go with the version read', async () => {
    await show(<Lifestyle />);
    for (const code of ['fr', 'yo', 'ha', 'ig', 'pcm'])
      await fireEvent.press(screen.getByTestId(`p1.language.${code}`));
    expect(screen.getByTestId('p1.languages.count')).toHaveTextContent(/6 of 6/);
    expect(screen.getByTestId('p1.language.sw')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('p1.save'));
    await flush();
    expect(updateProfile).toHaveBeenCalledWith(3, {
      languages: ['en', 'fr', 'yo', 'ha', 'ig', 'pcm'],
    });
    expect(enrich.saveAnswers).not.toHaveBeenCalled();
  });

  it('while the answers cannot be read there is a retry and nothing to save over', async () => {
    enrich.answers.mockRejectedValueOnce(problem('dependency_unavailable', 503));
    await show(<Lifestyle />);
    expect(screen.getByTestId('p1.loadError')).toBeOnTheScreen();
    expect(screen.queryByTestId('p1.save')).toBeNull();
    await fireEvent.press(screen.getByTestId('p1.retry'));
    await flush();
    expect(screen.getByTestId('p1.save')).toBeOnTheScreen();
  });

  it('a refused save says why and stays; in the flow it then moves on once saved', async () => {
    mockParams = { flow: 'premium' };
    enrich.saveAnswers.mockRejectedValueOnce(problem('entitlement', 403));
    await show(<Lifestyle />);
    await fireEvent.press(screen.getByTestId('p1.option.drink.social'));
    await fireEvent.press(screen.getByTestId('p1.save'));
    await flush();
    expect(screen.getByTestId('p1.error')).toBeOnTheScreen();
    expect(mockRouter.replace).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('p1.save'));
    await flush();
    expect(mockRouter.replace).toHaveBeenCalledWith('/upgrade/career?flow=premium');
  });
});

describe('P4 and GD4 photos and clips', () => {
  it('counts up to the plan being bought and uploads for it; extras wait for the plan', async () => {
    mockParams = { plan: 'gold', flow: 'gold' };
    view.mockResolvedValue(
      flowView(
        'gold',
        [
          { step: 'international', done: true },
          { step: 'safety_briefing', done: true },
          { step: 'media', done: false },
          { step: 'pay', done: false },
        ],
        { photos: 20, clips: 10 },
      ),
    );
    me.mockResolvedValue({
      ...ME,
      media: [slot('1', 1), slot('2', 2), slot('3', 3, { hidden_reason: 'pending_upgrade' })],
    } as Me);
    await show(<UpgradeMedia />);
    expect(screen.getByTestId('screen.GD4')).toBeOnTheScreen();
    expect(view).toHaveBeenCalledWith('gold');
    expect(screen.getByTestId('media.photos.count')).toHaveTextContent('Photos 3 of 20');
    expect(screen.getByTestId('media.clips.count')).toHaveTextContent('Clips 0 of 10');
    expect(screen.getByTestId('pm1.badge.photo.2')).toHaveTextContent('Visible once you upgrade');
    await fireEvent.press(screen.getByTestId('pm1.empty.photo.0'));
    expect(mockStart).toHaveBeenCalledWith('photo', 'gold');
  });

  it('next is payment: Continue opens the billing web app; Skip for now moves on with no write', async () => {
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    mockParams = { plan: 'premium', flow: 'premium' };
    view.mockResolvedValue(
      flowView('premium', [
        { step: 'lifestyle', done: true },
        { step: 'career', done: true },
        { step: 'preferences', done: true },
        { step: 'media', done: false },
        { step: 'pay', done: false },
      ]),
    );
    await show(<UpgradeMedia />);
    expect(screen.getByTestId('screen.P4')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('media.pay'));
    expect(open).toHaveBeenCalledWith('https://pay.example.test');
    await fireEvent.press(screen.getByTestId('media.skip'));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(mockStart).not.toHaveBeenCalled();
  });

  it('with the store purchase: the payment button opens P5 in the app, never the web checkout (P-1341)', async () => {
    mockStoreAvailable.mockReturnValue(true);
    useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': false });
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    mockParams = { plan: 'premium', flow: 'premium' };
    view.mockResolvedValue(
      flowView('premium', [
        { step: 'lifestyle', done: true },
        { step: 'career', done: true },
        { step: 'preferences', done: true },
        { step: 'media', done: false },
        { step: 'pay', done: false },
      ]),
    );
    await show(<UpgradeMedia />);
    expect(screen.queryByTestId('media.payUnavailable')).toBeNull();
    await fireEvent.press(screen.getByTestId('media.pay'));
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/pay?plan=premium');
    // Skip for now goes to P5 too: payment is the next step.
    await fireEvent.press(screen.getByTestId('media.skip'));
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith('/upgrade/pay?plan=premium'),
    );
    expect(open).not.toHaveBeenCalled();
    mockStoreAvailable.mockReturnValue(false);
  });

  it('with the link-out off: no payment button and no web checkout, an honest line instead (P-1110)', async () => {
    useFlagsStore.getState().setFlags({ 'payments.flutterwave_link_out': false });
    const open = jest.spyOn(Linking, 'openURL').mockResolvedValue(undefined);
    mockParams = { plan: 'premium', flow: 'premium' };
    view.mockResolvedValue(
      flowView('premium', [
        { step: 'lifestyle', done: true },
        { step: 'career', done: true },
        { step: 'preferences', done: true },
        { step: 'media', done: false },
        { step: 'pay', done: false },
      ]),
    );
    await show(<UpgradeMedia />);
    expect(screen.queryByTestId('media.pay')).toBeNull();
    expect(screen.getByTestId('media.payUnavailable')).toHaveTextContent(
      "Buying a plan isn't available in this app yet.",
    );
    // Skip moves on without opening the web checkout.
    await fireEvent.press(screen.getByTestId('media.skip'));
    expect(open).not.toHaveBeenCalled();
  });

  it('with no billing web app (or not https) there is no payment button', async () => {
    useConfigStore.setState({
      config: CONFIG({ config: { 'billing.web_app_url': 'http://pay.example.test' } }),
    });
    mockParams = { plan: 'premium', flow: 'premium' };
    view.mockResolvedValue(
      flowView('premium', [
        { step: 'media', done: false },
        { step: 'pay', done: false },
      ]),
    );
    await show(<UpgradeMedia />);
    expect(screen.queryByTestId('media.pay')).toBeNull();
    await fireEvent.press(screen.getByTestId('media.continue'));
    await flush();
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('payment already done: no payment button; the open slots stop at the limit', async () => {
    mockParams = { plan: 'premium', flow: 'premium' };
    view.mockResolvedValue(
      flowView(
        'premium',
        [
          { step: 'media', done: false },
          { step: 'pay', done: true },
        ],
        { photos: 4, clips: 3 },
      ),
    );
    await show(<UpgradeMedia />);
    expect(screen.queryByTestId('media.pay')).toBeNull();
    expect(screen.getByTestId('media.continue')).toBeOnTheScreen();
    expect(screen.getByTestId('pm1.empty.photo.1')).toBeOnTheScreen();
    expect(screen.queryByTestId('pm1.empty.photo.2')).toBeNull();
  });

  it('with no limit known yet the count has no maximum and one slot is open', async () => {
    mockParams = { plan: 'premium' };
    await show(<UpgradeMedia />);
    expect(view).not.toHaveBeenCalled();
    expect(screen.getByTestId('media.photos.count')).toHaveTextContent('Photos 2');
    expect(screen.getByTestId('pm1.empty.photo.0')).toBeOnTheScreen();
    expect(screen.queryByTestId('pm1.empty.photo.1')).toBeNull();
  });
});
