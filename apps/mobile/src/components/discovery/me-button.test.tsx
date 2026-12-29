import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, userEvent } from '@testing-library/react-native';
import { settingsCalls, type Me, type MemberSettings } from '@/lib/settings';
import { MeButton } from './me-button';

// P-1191 (TRX-965): D1's header, the member's own photo, ring, nickname, plan and verified mark.
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: { me: jest.fn(), settings: jest.fn() },
}));
const calls = jest.mocked(settingsCalls);
// The nickname, plan and mark are in the button's label, so they are hidden from screen readers.
const HIDDEN = { includeHiddenElements: true };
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

const show = async (onPress = jest.fn()) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <MeButton onPress={onPress} />
    </QueryClientProvider>,
  );
  return onPress;
};

// P-1221 (TRX-995): fake timers, so a press waits on no real clock and no timer outlives a test.
beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  calls.me.mockResolvedValue(ME);
  calls.settings.mockResolvedValue({ show_plan_ring: true } as MemberSettings);
});
afterEach(() => {
  jest.runOnlyPendingTimers();
  jest.useRealTimers();
});
const press = (element: Parameters<ReturnType<typeof userEvent.setup>['press']>[0]) =>
  userEvent.setup({ advanceTimers: jest.advanceTimersByTime }).press(element);

describe('D1 header (P-1191)', () => {
  it('shows the photo in its ring, the nickname, the plan in text and the verified mark; it opens the menu', async () => {
    const onPress = await show();
    expect(await screen.findByTestId('specs.me.nickname', HIDDEN)).toHaveTextContent('Ada');
    expect(screen.getByTestId('specs.me.plan', HIDDEN)).toHaveTextContent('Premium');
    expect(screen.getByTestId('specs.me.verified', HIDDEN)).toBeOnTheScreen();
    expect(screen.getByTestId('specs.me.photo')).toBeOnTheScreen();
    expect(screen.getByTestId('specs.me.avatar').props.style).toMatchObject({
      borderWidth: 2,
      borderStyle: 'solid',
    });
    const button = screen.getByTestId('specs.menu');
    expect(button.props.accessibilityRole).toBe('button');
    expect(button.props.accessibilityLabel).toBe('Open menu, Ada, Premium, Verified');
    // A real press: the fire-event helper would also find MeButton's own onPress prop up the tree.
    await press(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('an unverified basic member: the dashed ring, no mark, and the label says neither', async () => {
    calls.me.mockResolvedValue({ ...ME, role: 'BASIC', plan: 'free', is_verified: false });
    await show();
    expect(await screen.findByTestId('specs.me.plan', HIDDEN)).toHaveTextContent('Basic');
    expect(screen.queryByTestId('specs.me.verified', HIDDEN)).toBeNull();
    expect(screen.getByTestId('specs.me.avatar').props.style).toMatchObject({
      borderStyle: 'dashed',
    });
    expect(screen.getByTestId('specs.menu').props.accessibilityLabel).toBe('Open menu, Ada, Basic');
  });

  it('with the ring turned off there is none; with no photo, the blank avatar', async () => {
    calls.settings.mockResolvedValue({ show_plan_ring: false } as MemberSettings);
    calls.me.mockResolvedValue({ ...ME, media: [] });
    await show();
    await screen.findByTestId('specs.me.nickname', HIDDEN);
    expect(screen.getByTestId('specs.me.avatar').props.style).toMatchObject({ borderWidth: 0 });
    expect(screen.getByTestId('specs.me.photo.none')).toBeOnTheScreen();
  });

  it('while the member loads: a blank avatar, and the button still opens the menu', async () => {
    calls.me.mockReturnValue(new Promise(() => undefined));
    const onPress = await show();
    expect(screen.queryByTestId('specs.me.nickname', HIDDEN)).toBeNull();
    expect(screen.getByTestId('specs.menu').props.accessibilityLabel).toBe('Open menu');
    await press(screen.getByTestId('specs.menu'));
    expect(onPress).toHaveBeenCalledTimes(1);
  });
});
