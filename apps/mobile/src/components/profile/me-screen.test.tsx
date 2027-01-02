import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import MyProfile from '@/app/(tabs)/me';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { settingsCalls, type Me, type MemberSettings } from '@/lib/settings';

// MOD-04-MOB-01 (P-0663): D14 against a stand-in API and router.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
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
const AT = '2026-12-18T10:00:00.000Z';
const PROFILE: NonNullable<Me['profile']> = {
  nickname: 'Ada',
  nickname_is_default: false,
  nickname_changed_at: null,
  nickname_next_change_at: null,
  intention: 'long_term',
  bio: null,
  height_cm: null,
  relationship_history: null,
  job_title: null,
  employer: null,
  show_employer: false,
  industry_id: null,
  languages: [],
  profile_strength: 60,
  strength_hint: ['voice_prompt', 'photos'],
  premium_sections_done: [],
  version: 3,
};
const PHOTO: Me['media'][number] = {
  media_id: '0190f0f0-0000-7000-8000-0000000000b1',
  kind: 'photo',
  position: 1,
  is_main: true,
  status: 'active',
  face_match: 'match',
  moderation_status: 'approved',
  hidden_reason: null,
  url: 'https://media.example.test/main.webp',
  url_expires_at: AT,
};
const ME: Me = {
  id: '0190f0f0-0000-7000-8000-0000000000a1',
  email: 'ada@example.test',
  email_verified_at: AT,
  first_name: 'Adaeze',
  last_name: null,
  status: 'active',
  role: 'CLASSIC',
  plan: 'premium',
  is_verified: true,
  onboarding_step: 10,
  onboarding_completed_at: AT,
  locale: 'en',
  country: 'NG',
  profile: PROFILE,
  media: [PHOTO],
  prompts: { count: 0, positions: [] },
  upgrade_progress: { premium: [], gold: [] },
  // GET /v1/me's D2 status (GAP-MOD07-41, P-0729).
  presence_pref: 'online',
  status_note: null,
  unread: { chats: 0, likes: 0, activity: 0, requests: 0 },
};
const SETTINGS = { show_plan_ring: true } as MemberSettings;

const withQueries = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <MyProfile />
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useNetworkStore.setState({ online: true });
  calls.me.mockResolvedValue(ME);
  calls.settings.mockResolvedValue(SETTINGS);
});

describe('D14 My profile', () => {
  it('shows the photo in its ring, the nickname, the tier and the strength with what is missing', async () => {
    await withQueries();
    expect(await screen.findByText('Ada')).toBeOnTheScreen();
    expect(screen.getByTestId('me.photo').props.source).toEqual([{ uri: PHOTO.url }]);
    expect(screen.getByText('Premium')).toBeOnTheScreen();
    expect(screen.getByText('Profile strength 60%')).toBeOnTheScreen();
    expect(screen.getByTestId('me.strength.bar').props.style).toMatchObject({ width: '60%' });
    // The API sends them by weight (voice prompt first); the screen keeps the plan's order.
    expect(screen.getByText('Add photos and a voice prompt to stand out.')).toBeOnTheScreen();
    expect(screen.getByTestId('me.avatar').props.style).toMatchObject({
      borderWidth: 3,
      borderStyle: 'solid',
    });
    expect(screen.queryByTestId('me.offline')).toBeNull();
  });

  it('an unverified member gets the dashed basic ring', async () => {
    calls.me.mockResolvedValue({ ...ME, role: 'BASIC', plan: 'free', is_verified: false });
    await withQueries();
    expect(await screen.findByText('Basic')).toBeOnTheScreen();
    expect(screen.getByTestId('me.avatar').props.style).toMatchObject({
      borderWidth: 3,
      borderStyle: 'dashed',
    });
  });

  it('with the plan ring turned off there is no ring', async () => {
    calls.settings.mockResolvedValue({ show_plan_ring: false } as MemberSettings);
    await withQueries();
    expect(await screen.findByText('Premium')).toBeOnTheScreen();
    expect(screen.getByTestId('me.avatar').props.style).toMatchObject({ borderWidth: 0 });
  });

  it('without a photo or a profile: the blank avatar, the first name, no strength', async () => {
    calls.me.mockResolvedValue({ ...ME, role: 'ACTIVE', profile: null, media: [] });
    await withQueries();
    expect(await screen.findByText('Adaeze')).toBeOnTheScreen();
    expect(screen.getByText('Black Badge')).toBeOnTheScreen();
    expect(screen.getByTestId('me.photo.none')).toBeOnTheScreen();
    expect(screen.queryByTestId('me.strength')).toBeNull();
  });

  it('one missing element reads on its own', async () => {
    calls.me.mockResolvedValue({ ...ME, profile: { ...PROFILE, strength_hint: ['bio'] } });
    await withQueries();
    expect(await screen.findByText('Add a bio to stand out.')).toBeOnTheScreen();
  });

  it('nothing missing hides the hint', async () => {
    calls.me.mockResolvedValue({
      ...ME,
      profile: { ...PROFILE, profile_strength: 100, strength_hint: [] },
    });
    await withQueries();
    expect(await screen.findByText('Profile strength 100%')).toBeOnTheScreen();
    expect(screen.queryByTestId('me.strength.hint')).toBeNull();
  });

  it('the gear opens Settings and Edit profile opens PM1; the hidden entries are not shown', async () => {
    await withQueries();
    // The gear is in the loading header too: press the loaded screen's own (P-0666's lesson).
    await screen.findByText('Ada');
    await fireEvent.press(screen.getByTestId('me.settings'));
    expect(mockRouter.push).toHaveBeenCalledWith('/settings');
    await fireEvent.press(screen.getByTestId('me.edit'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/profile/edit');
    expect(screen.queryByText(/Preview/)).toBeNull();
    // P-1190 (GAP-MOD04-45): a paid member's plan entry opens BL1.
    await fireEvent.press(screen.getByTestId('me.plan'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/billing');
  });

  it('a free member has no BL1 entry; "See plans" opens D15 (P-1190, P-1436)', async () => {
    calls.me.mockResolvedValue({ ...ME, role: 'BASIC', plan: 'free', is_verified: false });
    await withQueries();
    await screen.findByText('Basic');
    expect(screen.queryByTestId('me.plan')).toBeNull();
    await fireEvent.press(screen.getByTestId('me.plans'));
    expect(mockRouter.push).toHaveBeenCalledWith('/upgrade/plans');
  });

  it('the gear opens Settings while the profile is still loading', async () => {
    calls.me.mockReturnValue(new Promise<Me>(() => {}));
    await withQueries();
    expect(screen.getByTestId('me.loading')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('me.settings'));
    expect(mockRouter.push).toHaveBeenCalledWith('/settings');
  });

  it('loads with a skeleton', async () => {
    let answer: (me: Me) => void = () => {};
    calls.me.mockReturnValueOnce(new Promise<Me>((done) => (answer = done)));
    await withQueries();
    expect(screen.getByTestId('me.loading')).toBeOnTheScreen();
    answer(ME);
    expect(await screen.findByText('Ada')).toBeOnTheScreen();
  });

  it('a failed read says so and retries', async () => {
    calls.me.mockRejectedValueOnce(
      new AppError({
        reason: 'dependency_unavailable',
        status: 503,
        requestId: 'req-1',
        retry: 'backoff',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await withQueries();
    expect(await screen.findByTestId('me.error')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('me.retry'));
    expect(await screen.findByText('Ada')).toBeOnTheScreen();
    expect(calls.me).toHaveBeenCalledTimes(2);
  });

  it('offline it says the profile is the saved one', async () => {
    useNetworkStore.setState({ online: false });
    await withQueries();
    expect(await screen.findByTestId('me.offline')).toHaveTextContent(
      "You're offline. This is your saved profile.",
    );
  });
});
