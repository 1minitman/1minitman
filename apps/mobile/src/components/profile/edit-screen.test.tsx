import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import {
  GestureHandlerRootView,
  State,
  type PanGestureHandler,
} from 'react-native-gesture-handler';
import { fireGestureHandler, getByGestureTestId } from 'react-native-gesture-handler/jest-utils';
import EditProfile from '@/app/profile/edit';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { profileCalls, type MeEntitlements } from '@/lib/profile';
import type { UploadState } from '@/lib/media-upload';
import { settingsCalls, type Me } from '@/lib/settings';

// MOD-04-MOB-01b (P-0664): PM1 against a stand-in API and router.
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
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: {
    entitlements: jest.fn(),
    reorder: jest.fn(),
    makeMain: jest.fn(),
    remove: jest.fn(),
    restore: jest.fn(),
    requestReview: jest.fn(),
  },
}));

// PM1's add (P-0668): the picker and the upload client stand behind this hook.
const mockUpload = {
  state: null as UploadState | null,
  busy: false,
  start: jest.fn(),
  cancel: jest.fn(),
  dismiss: jest.fn(),
};
jest.mock('@/lib/use-media-upload', () => ({ useMediaUpload: () => mockUpload }));

const me = jest.mocked(settingsCalls.me);
const calls = jest.mocked(profileCalls);
const AT = '2026-12-18T10:00:00.000Z';
type Slot = Me['media'][number];
const slot = (id: string, position: number, extra: Partial<Slot> = {}): Slot => ({
  media_id: `0190f0f0-0000-7000-8000-00000000000${id}`,
  kind: 'photo',
  position,
  is_main: false,
  status: 'active',
  face_match: 'match',
  moderation_status: 'approved',
  hidden_reason: null,
  url: `https://media.example.test/${id}.webp`,
  url_expires_at: AT,
  ...extra,
});
const MEDIA = [
  slot('1', 1, { is_main: true }),
  slot('2', 2),
  slot('3', 3, { status: 'processing', url: null }),
  slot('4', 1, { kind: 'clip', moderation_status: 'rejected' }),
];
const ME = {
  id: '0190f0f0-0000-7000-8000-0000000000a1',
  first_name: 'Adaeze',
  role: 'CLASSIC',
  plan: 'premium',
  profile: {
    nickname: 'Ada',
    nickname_next_change_at: '2027-01-09T10:00:00.000Z',
    intention: 'long_term',
    strength_hint: [],
    profile_strength: 60,
  },
  media: MEDIA,
  prompts: { count: 2, positions: [1, 3] },
} as unknown as Me;
const RIGHTS: MeEntitlements = {
  role: 'CLASSIC',
  plan: 'premium',
  is_verified: true,
  is_restricted: false,
  entitlements: { 'media.photos_max': 6, 'media.clips_max': 3 },
};
const ids = (slots: Slot[]) => slots.map((s) => s.media_id);

const withQueries = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <GestureHandlerRootView>
      <QueryClientProvider client={client}>
        <EditProfile />
      </QueryClientProvider>
    </GestureHandlerRootView>,
  );
};
const drag = async (testId: string, translationX: number, translationY = 0) =>
  act(async () =>
    fireGestureHandler<PanGestureHandler>(getByGestureTestId(testId), [
      { state: State.BEGAN, translationX: 0, translationY: 0 },
      { state: State.ACTIVE, translationX: translationX / 2, translationY: translationY / 2 },
      { state: State.END, translationX, translationY },
    ]),
  );

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useNetworkStore.setState({ online: true });
  me.mockResolvedValue(ME);
  calls.entitlements.mockResolvedValue(RIGHTS);
  mockUpload.state = null;
  mockUpload.busy = false;
});

describe('PM1 Edit profile', () => {
  it('shows each kind up to its cap, with MAIN, CHECKING and the refusal', async () => {
    await withQueries();
    expect(await screen.findByTestId('pm1.slot.photo.0')).toBeOnTheScreen();
    expect(screen.getByTestId('pm1.badge.photo.0')).toHaveTextContent('MAIN');
    expect(screen.queryByTestId('pm1.badge.photo.1')).toBeNull();
    expect(screen.getByTestId('pm1.badge.photo.2')).toHaveTextContent('CHECKING');
    // P-1075 (P-1081 M-19): a badge never runs past its 104 px tile; a longer label wraps.
    expect(screen.getByTestId('pm1.badge.photo.2').props.style).toMatchObject({ maxWidth: 96 });
    expect(screen.getByTestId('pm1.badge.clip.0')).toHaveTextContent('Not approved');
    // 6 photos and 3 clips on this plan: 3 and 2 empty places.
    expect(screen.getAllByTestId(/^pm1\.empty\.photo\./)).toHaveLength(3);
    expect(screen.getAllByTestId(/^pm1\.empty\.clip\./)).toHaveLength(2);
    expect(screen.getByTestId('pm1.slot.photo.1').props.accessibilityLabel).toBe('Photo 2');
    // A filled slot opens its PM2 sheet (P-0670); an empty one adds a file (P-0668).
    expect(screen.getByTestId('pm1.slot.photo.0').props.accessibilityRole).toBe('button');
    expect(screen.getByTestId('pm1.empty.photo.0').props.accessibilityRole).toBe('button');
    expect(screen.getByTestId('pm1.empty.photo.0').props.accessibilityLabel).toBe('Add a photo');
    expect(screen.getByTestId('pm1.empty.clip.0').props.accessibilityLabel).toBe('Add a clip');
  });

  it('an empty slot adds a file of its kind from the library (P-0668)', async () => {
    await withQueries();
    await fireEvent.press(await screen.findByTestId('pm1.empty.photo.1'));
    expect(mockUpload.start).toHaveBeenCalledWith('photo');
    await fireEvent.press(screen.getByTestId('pm1.empty.clip.0'));
    expect(mockUpload.start).toHaveBeenLastCalledWith('clip');
  });

  it('an add in progress shows how far it is and holds the slots', async () => {
    mockUpload.state = { phase: 'uploading', progress: 0.42 };
    mockUpload.busy = true;
    await withQueries();
    expect(await screen.findByTestId('pm1.upload.uploading')).toHaveTextContent('Uploading… 42%');
    // P-1185 (TRX-959): it can be stopped from its row.
    await fireEvent.press(screen.getByTestId('pm1.upload.cancel'));
    expect(mockUpload.cancel).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByTestId('pm1.empty.photo.0'));
    expect(mockUpload.start).not.toHaveBeenCalled();
    expect(screen.getByTestId('pm1.empty.photo.0').props.accessibilityState).toEqual({
      disabled: true,
    });
  });

  it('a refused file says why, and the message can be dismissed', async () => {
    mockUpload.state = { phase: 'refused', refusal: { reason: 'too_large', limit: 15_728_640 } };
    await withQueries();
    expect(await screen.findByTestId('pm1.upload.refusal')).toHaveTextContent(
      'That file is too big. The limit is 15 MB.',
    );
    await fireEvent.press(screen.getByTestId('pm1.upload.dismiss'));
    expect(mockUpload.dismiss).toHaveBeenCalled();
  });

  it('a finished add says the file is being checked', async () => {
    mockUpload.state = { phase: 'done', asset: {} as never };
    await withQueries();
    expect(await screen.findByTestId('pm1.upload.done')).toHaveTextContent(/checking it now/);
  });

  it('a plan with no clips shows no clip section', async () => {
    me.mockResolvedValue({ ...ME, media: MEDIA.slice(0, 2) });
    calls.entitlements.mockResolvedValue({
      ...RIGHTS,
      entitlements: { 'media.photos_max': 1, 'media.clips_max': 0 },
    });
    await withQueries();
    expect(await screen.findByTestId('pm1.slot.photo.1')).toBeOnTheScreen();
    expect(screen.queryByTestId('pm1.clips')).toBeNull();
    expect(screen.queryAllByTestId(/^pm1\.empty\.photo\./)).toHaveLength(0);
  });

  it('a drag moves a photo and saves the whole order; the main photo stays first', async () => {
    const moved = [MEDIA[0]!, MEDIA[2]!, MEDIA[1]!, MEDIA[3]!];
    calls.reorder.mockResolvedValue(moved.map((s, i) => ({ ...s, position: i < 3 ? i + 1 : 1 })));
    await withQueries();
    await screen.findByTestId('pm1.slot.photo.2');
    // Photo 3 dragged one place left, onto photo 2.
    await drag('pm1.drag.photo.2', -112);
    await waitFor(() => expect(calls.reorder).toHaveBeenCalledWith(ids(moved)));
    await waitFor(() =>
      expect(screen.getByTestId('pm1.badge.photo.1')).toHaveTextContent('CHECKING'),
    );
    expect(screen.queryByTestId('pm1.error')).toBeNull();
  });

  it('a drag that lands where it started, or on the main photo, saves nothing', async () => {
    await withQueries();
    await screen.findByTestId('pm1.slot.photo.1');
    await drag('pm1.drag.photo.1', 20);
    await drag('pm1.drag.photo.1', -112);
    expect(calls.reorder).not.toHaveBeenCalled();
  });

  it('a screen reader moves a slot with its actions; the main photo has none', async () => {
    const moved = [MEDIA[0]!, MEDIA[2]!, MEDIA[1]!, MEDIA[3]!];
    calls.reorder.mockResolvedValue(moved);
    await withQueries();
    const third = await screen.findByTestId('pm1.slot.photo.2');
    expect(third.props.accessibilityActions).toEqual([
      { name: 'moveEarlier', label: 'Move earlier' },
      { name: 'moveLater', label: 'Move later' },
    ]);
    expect(screen.getByTestId('pm1.slot.photo.0').props.accessibilityActions).toEqual([]);
    await act(async () => {
      fireEvent(third, 'accessibilityAction', { nativeEvent: { actionName: 'moveEarlier' } });
    });
    await waitFor(() => expect(calls.reorder).toHaveBeenCalledWith(ids(moved)));
  });

  it("a slot's Move later action moves it one place on", async () => {
    calls.reorder.mockResolvedValue(MEDIA);
    await withQueries();
    const second = await screen.findByTestId('pm1.slot.photo.1');
    await act(async () => {
      fireEvent(second, 'accessibilityAction', { nativeEvent: { actionName: 'moveLater' } });
    });
    await waitFor(() =>
      expect(calls.reorder).toHaveBeenCalledWith(ids([MEDIA[0]!, MEDIA[2]!, MEDIA[1]!, MEDIA[3]!])),
    );
  });

  it('a refused order goes back and says why', async () => {
    calls.reorder.mockRejectedValue(
      new AppError({
        reason: 'main_photo_required',
        status: 409,
        requestId: 'req-1',
        retry: 'never',
        fields: [],
        upsell: null,
        until: null,
        retryAfterSeconds: null,
      }),
    );
    await withQueries();
    await screen.findByTestId('pm1.slot.photo.2');
    await drag('pm1.drag.photo.2', -112);
    expect(await screen.findByTestId('pm1.error')).toBeOnTheScreen();
    expect(screen.getByTestId('pm1.badge.photo.2')).toHaveTextContent('CHECKING');
  });

  it('a clip moves among the clips only', async () => {
    const clip2 = slot('5', 2, { kind: 'clip' });
    me.mockResolvedValue({ ...ME, media: [...MEDIA, clip2] });
    calls.reorder.mockResolvedValue([...MEDIA.slice(0, 3), clip2, MEDIA[3]!]);
    await withQueries();
    await screen.findByTestId('pm1.slot.clip.1');
    await drag('pm1.drag.clip.1', -112);
    await waitFor(() =>
      expect(calls.reorder).toHaveBeenCalledWith(ids([...MEDIA.slice(0, 3), clip2, MEDIA[3]!])),
    );
  });

  it('the rows show the nickname with its next change, the intention and the prompts; PM3 rows open it', async () => {
    await withQueries();
    expect(await screen.findByText('Ada')).toBeOnTheScreen();
    expect(screen.getByTestId('pm1.nickname.note')).toHaveTextContent(
      'You can change it again on 9 January',
    );
    expect(screen.getByText('Long-term')).toBeOnTheScreen();
    expect(screen.getByText('2 of 3 answered')).toBeOnTheScreen();
    // PM8 (P-0799): the prompts row opens it.
    expect(screen.getByTestId('pm1.prompts').props.accessibilityRole).toBe('button');
    await fireEvent.press(screen.getByTestId('pm1.prompts'));
    expect(mockRouter.push).toHaveBeenCalledWith('/profile/prompts');
    // PM3 is: the nickname and the intention open it.
    for (const row of ['pm1.nickname', 'pm1.intention']) {
      expect(screen.getByTestId(row).props.accessibilityRole).toBe('button');
      await fireEvent.press(screen.getByTestId(row));
      expect(mockRouter.push).toHaveBeenLastCalledWith('/profile/about');
    }
    // P3 (P-1190): Partner preferences opens P3, as from D17.
    await fireEvent.press(screen.getByTestId('pm1.partnerPreferences'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/upgrade/preferences');
    expect(screen.getAllByText('›', { includeHiddenElements: true })).toHaveLength(4);
  });

  it('a verified member has Lifestyle and Career, noted while Premium is not held (P-0924)', async () => {
    me.mockResolvedValue({ ...ME, is_verified: true });
    await withQueries();
    await fireEvent.press(await screen.findByTestId('pm1.lifestyle'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/upgrade/lifestyle?return=pm1');
    await fireEvent.press(screen.getByTestId('pm1.career'));
    expect(mockRouter.push).toHaveBeenLastCalledWith('/upgrade/career?return=pm1');
    expect(screen.getByTestId('pm1.career.note')).toHaveTextContent(
      'Shown on your profile with Premium',
    );
  });

  it('with Premium held the rows carry no note (P-0924)', async () => {
    me.mockResolvedValue({ ...ME, is_verified: true });
    calls.entitlements.mockResolvedValue({
      ...RIGHTS,
      entitlements: { ...RIGHTS.entitlements, 'profile.premium_sections': true },
    });
    await withQueries();
    await screen.findByTestId('pm1.lifestyle');
    expect(screen.queryByTestId('pm1.lifestyle.note')).toBeNull();
  });

  it('an unverified member has neither (P-0924)', async () => {
    me.mockResolvedValue({ ...ME, is_verified: false });
    await withQueries();
    await screen.findByTestId('pm1.prompts');
    expect(screen.queryByTestId('pm1.lifestyle')).toBeNull();
    expect(screen.queryByTestId('pm1.career')).toBeNull();
  });

  it('offline it says so and nothing moves', async () => {
    useNetworkStore.setState({ online: false });
    await withQueries();
    expect(await screen.findByTestId('pm1.offline')).toBeOnTheScreen();
    await screen.findByTestId('pm1.slot.photo.2');
    await drag('pm1.drag.photo.2', -112);
    expect(calls.reorder).not.toHaveBeenCalled();
  });

  it('a slot opens its PM2 sheet, which closes again (P-0670)', async () => {
    await withQueries();
    await fireEvent.press(await screen.findByTestId('pm1.slot.photo.1'));
    expect(screen.getByTestId('pm2')).toBeOnTheScreen();
    expect(screen.getByText('Photo 2')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('pm2.close'));
    expect(screen.queryByTestId('pm2')).toBeNull();
  });

  it('a delete shows Undo until its window closes; Undo restores', async () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-18T10:00:00.000Z') });
    calls.remove.mockResolvedValue('2026-12-18T10:00:10.000Z');
    calls.restore.mockResolvedValue();
    await withQueries();
    await fireEvent.press(await screen.findByTestId('pm1.slot.photo.1'));
    await fireEvent.press(screen.getByTestId('pm2.delete'));
    expect(await screen.findByTestId('pm1.undo')).toHaveTextContent(/Photo deleted\./);
    await fireEvent.press(screen.getByTestId('pm1.undo.undo'));
    await waitFor(() => expect(calls.restore).toHaveBeenCalledWith(MEDIA[1]!.media_id));
    await waitFor(() => expect(screen.queryByTestId('pm1.undo')).toBeNull());

    await fireEvent.press(screen.getByTestId('pm1.slot.photo.1'));
    await fireEvent.press(screen.getByTestId('pm2.delete'));
    expect(await screen.findByTestId('pm1.undo')).toBeOnTheScreen();
    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });
    expect(screen.queryByTestId('pm1.undo')).toBeNull();
    jest.useRealTimers();
  });

  // Real time: TanStack Query keeps the timers it loaded with, so fake ones never reach it.
  it('while a file is being checked the member is read again', async () => {
    await withQueries();
    await screen.findByTestId('pm1.badge.photo.2');
    expect(me).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(me).toHaveBeenCalledTimes(2), { timeout: 6000 });
  }, 10_000);

  it('loads with a skeleton; a failed read says so', async () => {
    let answer: (value: Me) => void = () => {};
    me.mockReturnValueOnce(new Promise<Me>((done) => (answer = done)));
    await withQueries();
    expect(screen.getByTestId('pm1.loading')).toBeOnTheScreen();
    answer(ME);
    expect(await screen.findByTestId('pm1.slot.photo.0')).toBeOnTheScreen();
  });

  it('a failed read says so, with no slots', async () => {
    calls.entitlements.mockRejectedValue(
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
    expect(await screen.findByTestId('pm1.error')).toBeOnTheScreen();
    expect(screen.queryByTestId('pm1.loading')).toBeNull();
    expect(screen.queryByTestId('pm1.slot.photo.0')).toBeNull();
  });
});
