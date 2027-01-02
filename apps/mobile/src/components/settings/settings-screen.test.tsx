import {
  focusManager,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import Settings from '@/app/settings';
import { securityCalls } from '@/lib/auth/security';
import { session } from '@/lib/auth/session';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { AppError } from '@/lib/errors';
import { profileCalls, type MeEntitlements } from '@/lib/profile';
import { lapseCalls } from '@/lib/lapse';
import { settingsCalls, type Me, type MemberSettings, type SignInMethod } from '@/lib/settings';
import { upgradeCalls, type UpgradeView } from '@/lib/upgrade';
import { useNetworkStore } from '@/lib/network';
import { standingCalls } from '@/lib/standing';
import { STANDING } from '@/lib/standing.test-support';

// MOD-03-MOB-08b: D17 against a stand-in API and router, in the catalogue's words (board M-D17).
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/auth/session', () => ({ session: { signOut: jest.fn() } }));
jest.mock('@/lib/auth/security', () => ({
  ...jest.requireActual('@/lib/auth/security'),
  securityCalls: { sessions: jest.fn() },
}));
jest.mock('@/lib/upgrade', () => ({
  ...jest.requireActual('@/lib/upgrade'),
  upgradeCalls: { view: jest.fn(), acknowledgeBriefing: jest.fn() },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: { entitlements: jest.fn() },
}));
jest.mock('@/lib/lapse', () => ({
  ...jest.requireActual('@/lib/lapse'),
  lapseCalls: { view: jest.fn(), save: jest.fn() },
}));
jest.mock('@/lib/standing', () => ({
  ...jest.requireActual('@/lib/standing'),
  standingCalls: { read: jest.fn(), appeal: jest.fn() },
}));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: {
    me: jest.fn(),
    settings: jest.fn(),
    update: jest.fn(),
    signInMethods: jest.fn(),
  },
}));

const calls = jest.mocked(settingsCalls);
const goldFlow = jest.mocked(upgradeCalls.view);
const entitlements = jest.mocked(profileCalls.entitlements);
const lapseView = jest.mocked(lapseCalls.view);
const sessions = jest.mocked(securityCalls.sessions);
const signOut = jest.mocked(session.signOut);
const AT = '2026-12-12T10:00:00.000Z';
const ME = {
  id: '0190f0f0-0000-7000-8000-0000000000a1',
  email: 'ada@example.test',
  email_verified_at: AT,
  first_name: 'Ada',
  last_name: null,
  status: 'active',
  role: 'BASIC',
  plan: 'free',
  is_verified: false,
  onboarding_step: 10,
  onboarding_completed_at: AT,
  locale: 'en',
  country: null,
} as Me;
// `coach_tips_done_at` is #372's (TRX-196); asserted so the fixture fits before and after it.
const SETTINGS = {
  theme: 'system',
  data_saver: false,
  haptics_enabled: true,
  sounds_enabled: false,
  reduce_motion: null,
  show_active_status: true,
  discreet_mode: false,
  show_plan_ring: true,
  send_read_receipts: false,
  intro_time: 'standard',
  locale: 'en',
  coach_tips_done_at: null,
  show_distance: true,
  incognito: false,
  paused: false,
  paused_at: null,
} as MemberSettings;
const method = (kind: SignInMethod['method'], extra: Partial<SignInMethod> = {}): SignInMethod => ({
  method: kind,
  added_at: AT,
  removable: true,
  ...extra,
});
const held = (plan: MeEntitlements['plan']): MeEntitlements => ({
  role: plan === 'free' ? 'ACTIVE' : plan === 'premium' ? 'CLASSIC' : 'SUPER',
  plan,
  is_verified: plan === 'gold',
  is_restricted: false,
  entitlements: {},
});
const session1 = (id: string, current: boolean) => ({
  id,
  auth_method: 'password' as const,
  created_at: AT,
  last_used_at: AT,
  city: null,
  device: null,
  current,
});
const refusal = (reason: string) =>
  new AppError({
    reason,
    status: 503,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const open = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <Settings />
    </QueryClientProvider>,
  );
  await screen.findByTestId('settings.planRing');
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  calls.me.mockResolvedValue(ME);
  jest
    .mocked(standingCalls.read)
    .mockResolvedValue(STANDING({ status: 'active', restriction: null, actions: ['sign_out'] }));
  entitlements.mockResolvedValue(held('free'));
  // An unverified member: the Gold flow is refused, so GD3's row stays hidden.
  goldFlow.mockRejectedValue(refusal('entitlement'));
  calls.settings.mockResolvedValue(SETTINGS);
  calls.signInMethods.mockResolvedValue([method('password')]);
  sessions.mockResolvedValue([session1('s1', true), session1('s2', false), session1('s3', false)]);
  lapseView.mockRejectedValue(
    new AppError({
      reason: 'illegal_state',
      status: 409,
      requestId: 'req-1',
      retry: 'never',
      fields: [],
      upsell: null,
      until: null,
      retryAfterSeconds: null,
    }),
  );
});

describe('D17 settings', () => {
  it('no lapse coming: no "Choose what to keep"; one coming: the row opens BL6 (P-0898)', async () => {
    await open();
    expect(screen.queryByTestId('settings.lapse')).toBeNull();
    await screen.unmount();
    lapseView.mockResolvedValue({
      subscription_id: '0190f0f0-0000-7000-8000-0000000000c1',
      lapse_at: AT,
      to_role: 'ACTIVE',
      limits: { photos: 6, clips: 1, conversations: 3 },
      choice: null,
      hide_until: null,
    });
    await open();
    await fireEvent.press(await screen.findByTestId('settings.lapse'));
    expect(mockRouter.push).toHaveBeenCalledWith('/billing/lapse');
  });

  it('shows the rows the API backs, and hides the sections it does not yet', async () => {
    await open();
    expect(screen.getByText('Settings')).toBeOnTheScreen();
    expect(screen.getByTestId('settings.plan')).toHaveProp(
      'accessibilityLabel',
      'Plan & billing: Free',
    );
    expect(screen.getByTestId('settings.email')).toHaveProp(
      'accessibilityLabel',
      'Email: ada@example.test',
    );
    expect(await screen.findByText('3 devices')).toBeOnTheScreen();
    expect(screen.getByText('Not yet')).toBeOnTheScreen();
    expect(screen.queryByTestId('settings.phone')).toBeNull();
    expect(screen.queryByTestId('settings.providers')).toBeNull();
    for (const hidden of ['NOTIFICATIONS', 'Read receipts', 'Trusted contacts', 'Delete account']) {
      expect(screen.queryByText(hidden)).toBeNull();
    }
    // H5 (P-0751): blocked and hidden people.
    await fireEvent.press(screen.getByTestId('settings.blocked'));
    expect(mockRouter.push).toHaveBeenCalledWith('/settings/blocked');
    // LG6 (P-1439): privacy and data.
    await fireEvent.press(screen.getByTestId('settings.privacy'));
    expect(mockRouter.push).toHaveBeenCalledWith('/settings/privacy');
    // P3 (P-0778): partner preferences.
    await fireEvent.press(screen.getByTestId('settings.partnerPreferences'));
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/preferences');
    // OB2 (P-0733): the language row opens the language sheet.
    await fireEvent.press(screen.getByTestId('settings.language'));
    expect(mockRouter.push).toHaveBeenCalledWith('/language');
    expect(screen.getByTestId('settings.planRing').props.value).toBe(true);
    expect(screen.getByTestId('settings.theme.system').props.accessibilityState).toEqual({
      checked: true,
    });
    // P-1075: 44 pt targets; the selected segment is outlined, not shown by colour alone.
    const segment = screen.getByTestId('settings.theme.system').props.className as string;
    expect(segment).toContain('min-h-touch');
    expect(segment).toContain('border-border-strong');
    expect(screen.getByTestId('settings.theme.dark').props.className).not.toContain('border');
  });

  it('the e-mail and devices open PM5; the plan and verification open nothing yet', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('settings.security'));
    expect(mockRouter.push).toHaveBeenCalledWith('/settings/security');
    await fireEvent.press(screen.getByTestId('settings.email'));
    expect(mockRouter.push).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('settings.plan').props.onPress).toBeUndefined();
    expect(screen.getByTestId('settings.verification').props.onPress).toBeUndefined();
  });

  it('a verified Gold member with a phone and both providers sees them', async () => {
    calls.me.mockResolvedValue({ ...ME, plan: 'gold', is_verified: true });
    calls.signInMethods.mockResolvedValue([
      method('password'),
      method('google'),
      method('apple'),
      method('phone', { phone_hint: '•••• 4521' }),
    ]);
    sessions.mockResolvedValue([session1('s1', true)]);
    await open();
    expect(await screen.findByText('Google and Apple linked')).toBeOnTheScreen();
    expect(screen.getByText('•••• 4521')).toBeOnTheScreen();
    expect(screen.getByText('Gold')).toBeOnTheScreen();
    expect(screen.getByText('Verified')).toBeOnTheScreen();
    expect(screen.getByText('1 device')).toBeOnTheScreen();
  });

  it('a switch saves at once and keeps the answer', async () => {
    calls.update.mockResolvedValue({ ...SETTINGS, show_plan_ring: false });
    await open();
    await fireEvent(screen.getByTestId('settings.planRing'), 'valueChange', false);
    expect(calls.update).toHaveBeenCalledWith({ show_plan_ring: false });
    await waitFor(() => expect(screen.getByTestId('settings.planRing').props.value).toBe(false));
  });

  it('the change shows before the API answers', async () => {
    let answer!: (settings: MemberSettings) => void;
    calls.update.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    await open();
    await fireEvent(screen.getByTestId('settings.planRing'), 'valueChange', false);
    await waitFor(() => expect(screen.getByTestId('settings.planRing').props.value).toBe(false));
    answer({ ...SETTINGS, show_plan_ring: false });
    await waitFor(() => expect(screen.getByTestId('settings.planRing').props.value).toBe(false));
  });

  it('a refusal puts back only its own field; a quick change that succeeded stays', async () => {
    let refuse!: (error: Error) => void;
    let accept!: (settings: MemberSettings) => void;
    calls.update
      .mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          refuse = reject;
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          accept = resolve;
        }),
      );
    await open();
    await fireEvent(screen.getByTestId('settings.planRing'), 'valueChange', false);
    await fireEvent(screen.getByTestId('settings.activeNow'), 'valueChange', false);
    await waitFor(() => expect(calls.update).toHaveBeenCalledTimes(2));
    // The second change is saved first, and its answer is in place before the first is refused.
    accept({ ...SETTINGS, show_active_status: false });
    await waitFor(() => expect(screen.getByTestId('settings.activeNow').props.value).toBe(false));
    refuse(refusal('dependency_unavailable'));
    await waitFor(() => expect(screen.getByTestId('settings.error')).toBeOnTheScreen());
    // Only the refused field goes back: putting back the whole earlier snapshot would turn
    // "Active now" on again.
    expect(screen.getByTestId('settings.planRing').props.value).toBe(true);
    expect(screen.getByTestId('settings.activeNow').props.value).toBe(false);
  });

  it('a refused change goes back and says why', async () => {
    calls.update.mockRejectedValue(refusal('dependency_unavailable'));
    await open();
    await fireEvent(screen.getByTestId('settings.activeNow'), 'valueChange', false);
    expect(calls.update).toHaveBeenCalledWith({ show_active_status: false });
    await waitFor(() => expect(screen.getByTestId('settings.activeNow').props.value).toBe(true));
    expect(screen.getByTestId('settings.error').props).toMatchObject({
      accessibilityRole: 'alert',
      accessibilityLiveRegion: 'assertive',
    });
  });

  it('appearance saves the theme picked; the current one does nothing', async () => {
    calls.update.mockResolvedValue({ ...SETTINGS, theme: 'dark' });
    await open();
    await fireEvent.press(screen.getByTestId('settings.theme.system'));
    expect(calls.update).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('settings.theme.dark'));
    expect(calls.update).toHaveBeenCalledWith({ theme: 'dark' });
    await waitFor(() =>
      expect(screen.getByTestId('settings.theme.dark').props.accessibilityState).toEqual({
        checked: true,
      }),
    );
  });

  it('sign out ends the session and returns to the start', async () => {
    signOut.mockResolvedValue();
    await open();
    await fireEvent.press(screen.getByTestId('settings.signOut'));
    expect(signOut).toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  it('P-1167: offline, the switches are off and say why; back online they work', async () => {
    await open();
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('settings.planRing')).toBeDisabled();
    expect(screen.getByTestId('settings.activeNow')).toBeDisabled();
    expect(screen.getByTestId('settings.offline')).toHaveTextContent(
      "You're offline. Check your connection and try again.",
    );
    await act(async () => useNetworkStore.setState({ online: true }));
    expect(screen.getByTestId('settings.planRing')).toBeEnabled();
    expect(screen.queryByTestId('settings.offline')).toBeNull();
  });

  it('P-1189: DISCOVERY has Filters, Show my distance (saved) and Incognito, off and saying so without Gold', async () => {
    calls.update.mockResolvedValue({ ...SETTINGS, show_distance: false });
    await open();
    expect(screen.getByText('DISCOVERY')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('settings.filters'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/filters');
    const distance = screen.getByTestId('settings.showDistance');
    expect(distance.props.value).toBe(true);
    expect(distance.props.accessibilityLabel).toBe('Show my distance');
    await fireEvent(distance, 'valueChange', false);
    expect(calls.update).toHaveBeenCalledWith({ show_distance: false });
    await waitFor(() =>
      expect(screen.getByTestId('settings.showDistance').props.value).toBe(false),
    );
    // Free plan: Incognito is off and says it comes with Gold.
    expect(screen.getByTestId('settings.incognito')).toBeDisabled();
    expect(screen.getByText("Comes with Gold: only people you've liked see you")).toBeOnTheScreen();
  });

  it('P-1189: with Gold, Incognito saves; a choice kept from Gold can still be turned off', async () => {
    entitlements.mockResolvedValue({
      ...held('gold'),
      entitlements: { 'discovery.incognito': true },
    });
    calls.update.mockResolvedValue({ ...SETTINGS, incognito: true });
    await open();
    expect(screen.getByTestId('settings.incognito')).toBeEnabled();
    expect(screen.getByText("Only people you've liked see you in their specs")).toBeOnTheScreen();
    await fireEvent(screen.getByTestId('settings.incognito'), 'valueChange', true);
    expect(calls.update).toHaveBeenCalledWith({ incognito: true });
    await screen.unmount();

    entitlements.mockResolvedValue(held('free'));
    calls.settings.mockResolvedValue({ ...SETTINGS, incognito: true });
    await open();
    expect(screen.getByTestId('settings.incognito')).toBeEnabled();
  });

  it('P-1189: the discovery switches are off while offline', async () => {
    await open();
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('settings.showDistance')).toBeDisabled();
    await act(async () => useNetworkStore.setState({ online: true }));
    expect(screen.getByTestId('settings.showDistance')).toBeEnabled();
  });

  it('P-1186: data saver is a switch that saves on the server, labelled, and off while offline', async () => {
    calls.update.mockResolvedValue({ ...SETTINGS, data_saver: true });
    await open();
    const toggle = screen.getByTestId('settings.dataSaver');
    expect(toggle.props.value).toBe(false);
    expect(toggle.props.accessibilityLabel).toBe('Data saver');
    expect(screen.getByText('Extra photos and clips load when you tap them')).toBeOnTheScreen();
    await fireEvent(toggle, 'valueChange', true);
    expect(calls.update).toHaveBeenCalledWith({ data_saver: true });
    await waitFor(() => expect(screen.getByTestId('settings.dataSaver').props.value).toBe(true));
    await act(async () => useNetworkStore.setState({ online: false }));
    expect(screen.getByTestId('settings.dataSaver')).toBeDisabled();
    await act(async () => useNetworkStore.setState({ online: true }));
    expect(screen.getByTestId('settings.dataSaver')).toBeEnabled();
  });

  it('P-1308: ACCESSIBILITY offers the 1-Minute Intro length, one choice per row, the saved one checked', async () => {
    await open();
    expect(screen.getByText('ACCESSIBILITY')).toBeOnTheScreen();
    expect(screen.getByTestId('settings.introTime').props).toMatchObject({
      accessibilityRole: 'radiogroup',
      accessibilityLabel: '1-Minute Intro',
    });
    expect(screen.getByText('More time or no timer applies to intros with you.')).toBeOnTheScreen();
    const labels = { standard: 'Standard', extended: 'More time', untimed: 'No timer' } as const;
    for (const [time, label] of Object.entries(labels)) {
      const choice = screen.getByTestId(`settings.introTime.${time}`);
      expect(choice.props.accessibilityRole).toBe('radio');
      expect(choice.props.accessibilityState).toEqual({
        checked: time === 'standard',
        disabled: false,
      });
      expect(choice).toHaveTextContent(label);
    }
  });

  it('P-1308: picking a length saves it; the current one does nothing; a refusal puts it back', async () => {
    calls.update.mockResolvedValueOnce({ ...SETTINGS, intro_time: 'untimed' });
    await open();
    await fireEvent.press(screen.getByTestId('settings.introTime.standard'));
    expect(calls.update).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('settings.introTime.untimed'));
    expect(calls.update).toHaveBeenCalledWith({ intro_time: 'untimed' });
    await waitFor(() =>
      expect(
        screen.getByTestId('settings.introTime.untimed').props.accessibilityState.checked,
      ).toBe(true),
    );
    expect(screen.getByTestId('settings.introTime.standard').props.accessibilityState.checked).toBe(
      false,
    );

    calls.update.mockRejectedValueOnce(refusal('dependency_unavailable'));
    await fireEvent.press(screen.getByTestId('settings.introTime.extended'));
    expect(calls.update).toHaveBeenLastCalledWith({ intro_time: 'extended' });
    await waitFor(() =>
      expect(
        screen.getByTestId('settings.introTime.untimed').props.accessibilityState.checked,
      ).toBe(true),
    );
    expect(screen.getByTestId('settings.introTime.extended').props.accessibilityState.checked).toBe(
      false,
    );
    expect(screen.getByTestId('settings.error')).toBeOnTheScreen();
  });

  it('P-1308: the intro length choices are off while offline', async () => {
    await open();
    await act(async () => useNetworkStore.setState({ online: false }));
    await fireEvent.press(screen.getByTestId('settings.introTime.extended'));
    expect(calls.update).not.toHaveBeenCalled();
    expect(screen.getByTestId('settings.introTime.extended')).toBeDisabled();
    await act(async () => useNetworkStore.setState({ online: true }));
    expect(screen.getByTestId('settings.introTime.extended')).toBeEnabled();
  });

  it('settings that cannot load say so, and show no switches', async () => {
    calls.settings.mockRejectedValue(refusal('dependency_unavailable'));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await render(
      <QueryClientProvider client={client}>
        <Settings />
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId('settings.error')).toBeOnTheScreen();
    expect(screen.queryByTestId('settings.planRing')).toBeNull();
  });
});

describe("D17's Safety briefing row (GD3, P-0915)", () => {
  const flow = (steps: UpgradeView['steps']): UpgradeView => ({
    plan: 'gold',
    held: false,
    steps,
    next: steps.find((step) => !step.done)?.step ?? null,
    pending_action: null,
    // P-0926: Gold's photo and clip slots, as seeded.
    media_limits: { photos: 20, clips: 10 },
  });

  it('hidden when the Gold flow is refused (an unverified member)', async () => {
    await open();
    await waitFor(() => expect(goldFlow).toHaveBeenCalledWith('gold'));
    expect(screen.queryByTestId('settings.safetyBriefing')).toBeNull();
    expect(screen.queryByTestId('settings.international')).toBeNull();
  });

  it('shown when the Gold flow lists the briefing; it opens GD3', async () => {
    goldFlow.mockResolvedValue(
      flow([
        { step: 'international', done: false },
        { step: 'safety_briefing', done: false },
        { step: 'media', done: false },
        { step: 'pay', done: false },
      ]),
    );
    await open();
    await fireEvent.press(await screen.findByTestId('settings.safetyBriefing'));
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/safety-briefing');
  });

  it('"International countries" shows when the Gold flow lists that step; it opens GD2', async () => {
    goldFlow.mockResolvedValue(flow([{ step: 'international', done: false }]));
    await open();
    await fireEvent.press(await screen.findByTestId('settings.international'));
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/international');
    expect(screen.queryByTestId('settings.safetyBriefing')).toBeNull();
  });

  it('"International countries" says so while no country but the member\'s own is open', async () => {
    goldFlow.mockResolvedValue(flow([{ step: 'international', done: false }]));
    const open1 = (iso2: string) => ({
      iso2,
      name_key: `country.${iso2.toLowerCase()}`,
      dial_code: '+234',
      default_locale: 'en' as const,
      emergency_number: null,
      emergency_number_verified: false,
      allows_international: true,
      is_launch_market: true,
      default_market_status: null,
    });
    calls.me.mockResolvedValue({ ...ME, country: 'NG' });
    useConfigStore.setState({ config: CONFIG({ countries: [open1('NG')] }) });
    await open();
    expect(await screen.findByTestId('settings.international')).toHaveProp(
      'accessibilityLabel',
      'International countries: No other countries are open yet.',
    );
    await screen.unmount();
    useConfigStore.setState({ config: CONFIG({ countries: [open1('NG'), open1('GH')] }) });
    await open();
    expect(await screen.findByTestId('settings.international')).toHaveProp(
      'accessibilityLabel',
      'International countries: ',
    );
    useConfigStore.setState({ config: null });
  });

  it('hidden when the flow has no briefing step', async () => {
    goldFlow.mockResolvedValue(flow([{ step: 'pay', done: false }]));
    await open();
    await waitFor(() => expect(goldFlow).toHaveBeenCalled());
    expect(screen.queryByTestId('settings.safetyBriefing')).toBeNull();
  });

  it("a Gold member sees it without reading the flow (that read would use up GD6's action)", async () => {
    calls.me.mockResolvedValue({ ...ME, plan: 'gold', is_verified: true });
    entitlements.mockResolvedValue(held('gold'));
    await open();
    expect(await screen.findByTestId('settings.safetyBriefing')).toBeOnTheScreen();
    expect(screen.getByTestId('settings.international')).toBeOnTheScreen();
    expect(goldFlow).not.toHaveBeenCalled();
  });

  it('nor when the entitlements are already Gold and /v1/me still says Premium (just paid on the web)', async () => {
    calls.me.mockResolvedValue({ ...ME, plan: 'premium', is_verified: true });
    entitlements.mockResolvedValue(held('gold'));
    await open();
    expect(await screen.findByTestId('settings.safetyBriefing')).toBeOnTheScreen();
    expect(goldFlow).not.toHaveBeenCalled();
  });

  it('the flow is read once: not again when the app comes back to the foreground', async () => {
    calls.me.mockResolvedValue({ ...ME, plan: 'premium', is_verified: true });
    entitlements.mockResolvedValue(held('premium'));
    await open();
    await waitFor(() => expect(goldFlow).toHaveBeenCalledTimes(1));
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(entitlements.mock.calls.length).toBeGreaterThan(1));
    expect(goldFlow).toHaveBeenCalledTimes(1);
    focusManager.setFocused(undefined);
  });

  it('nor when the connection comes back', async () => {
    calls.me.mockResolvedValue({ ...ME, plan: 'premium', is_verified: true });
    entitlements.mockResolvedValue(held('premium'));
    await open();
    await waitFor(() => expect(goldFlow).toHaveBeenCalledTimes(1));
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
    await waitFor(() => expect(entitlements.mock.calls.length).toBeGreaterThan(1));
    expect(goldFlow).toHaveBeenCalledTimes(1);
  });

  it('waits for the entitlements before reading the flow', async () => {
    calls.me.mockResolvedValue({ ...ME, plan: 'premium', is_verified: true });
    let answer: (value: MeEntitlements) => void = () => undefined;
    entitlements.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await open();
    expect(goldFlow).not.toHaveBeenCalled();
    await act(async () => answer(held('gold')));
    expect(await screen.findByTestId('settings.safetyBriefing')).toBeOnTheScreen();
    expect(goldFlow).not.toHaveBeenCalled();
  });
});

describe('D17 Delete account (P-1433)', () => {
  it('is hidden while the account status does not list delete', async () => {
    await open();
    await waitFor(() => expect(standingCalls.read).toHaveBeenCalled());
    expect(screen.queryByTestId('settings.deleteAccount')).toBeNull();
  });

  it('shows when delete is listed and opens AS2', async () => {
    jest
      .mocked(standingCalls.read)
      .mockResolvedValue(
        STANDING({ status: 'active', restriction: null, actions: ['sign_out', 'delete'] }),
      );
    await open();
    await fireEvent.press(await screen.findByTestId('settings.deleteAccount'));
    expect(mockRouter.push).toHaveBeenCalledWith('/account/delete');
  });
});
