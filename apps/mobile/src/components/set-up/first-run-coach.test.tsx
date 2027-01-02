import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { COACH_DONE, coachDone } from '@/lib/sign-up/coach';
import { kv } from '@/lib/storage/kv';
import { useSessionStore } from '@/stores/session';
import { FirstRunCoach } from './first-run-coach';

jest.mock('expo-haptics', () => ({ selectionAsync: jest.fn(() => Promise.resolve()) }));

const member = (status: 'active' | 'onboarding') => ({
  id: '0190a000-0000-7000-8000-000000000371',
  status,
  onboarding_step: 10,
  onboarding_completed_at: status === 'active' ? '2026-12-12T00:00:00.000Z' : null,
  locale: 'en' as const,
});

/** `GET /v1/me/settings` as the API answers it; `done` is `coach_tips_done_at`. */
const settings = (done: string | null) => ({
  theme: 'system',
  data_saver: false,
  haptics_enabled: true,
  sounds_enabled: true,
  reduce_motion: null,
  show_active_status: true,
  discreet_mode: false,
  show_plan_ring: true,
  send_read_receipts: true,
  intro_time: 'standard',
  locale: 'en',
  // P-1034 (TRX-810): D17's profile switches.
  show_distance: true,
  incognito: false,
  paused: false,
  paused_at: null,
  coach_tips_done_at: done,
});
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

let fetchMock: jest.SpyInstance;
/** The API's answer to the settings read; the write always succeeds. */
let readAnswer: () => Response;
const calls = async () =>
  Promise.all(
    fetchMock.mock.calls.map(async ([request]: [Request]) => ({
      method: request.method,
      path: new URL(request.url).pathname,
      body: request.method === 'PUT' ? (JSON.parse(await request.clone().text()) as unknown) : null,
    })),
  );

beforeEach(() => {
  kv.remove(COACH_DONE);
  useSessionStore.getState().setMember(member('active'));
  readAnswer = () => json(200, settings(null));
  fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (request) =>
      (request as Request).method === 'GET'
        ? readAnswer()
        : json(200, settings('2026-12-15T10:00:00.000Z')),
    );
});
afterEach(() => {
  useSessionStore.getState().clear();
  fetchMock.mockRestore();
});

describe('C8 · first-run coach', () => {
  it('walks the four tips with the board’s words, then "Start browsing" ends it for good', async () => {
    await render(<FirstRunCoach name="Ada" />);
    expect(screen.getByText('WELCOME, ADA · TIP 1 OF 4')).toBeOnTheScreen();
    expect(screen.getByRole('header')).toHaveTextContent('Meet your specs');
    expect(
      screen.getByText(
        'A spec is a verified person who wants what you want. Shared specs show what you have in common.',
      ),
    ).toBeOnTheScreen();
    for (const [n, title] of [
      [2, 'Like'],
      [3, 'Somewhat'],
      [4, 'Pass'],
    ] as const) {
      await fireEvent.press(screen.getByTestId('coach.next'));
      expect(screen.getByText(`WELCOME, ADA · TIP ${n} OF 4`)).toBeOnTheScreen();
      expect(screen.getByRole('header')).toHaveTextContent(title);
    }
    expect(screen.getByRole('button', { name: 'Start browsing' })).toBeOnTheScreen();
    expect(coachDone()).toBe(false);
    await fireEvent.press(screen.getByTestId('coach.next'));
    expect(screen.queryByTestId('coach')).toBeNull();
    expect(coachDone()).toBe(true);
    // Recorded for the member (TRX-196), not only on this device.
    await waitFor(async () =>
      expect(await calls()).toContainEqual({
        method: 'PUT',
        path: '/v1/me/settings',
        body: { coach_tips_done: true },
      }),
    );
  });

  it('a member who finished the tips on another device does not see them: the API closes them', async () => {
    readAnswer = () => json(200, settings('2026-12-14T09:00:00.000Z'));
    await render(<FirstRunCoach name="Ada" />);
    await waitFor(() => expect(screen.queryByTestId('coach')).toBeNull());
    expect(coachDone()).toBe(true);
    expect((await calls()).map((c) => c.method)).toEqual(['GET']);
  });

  it('a failed settings read leaves the tips open', async () => {
    readAnswer = () => json(503, { status: 503, reason: 'dependency_unavailable' });
    await render(<FirstRunCoach />);
    await waitFor(async () => expect(await calls()).toHaveLength(1));
    expect(screen.getByTestId('coach')).toBeOnTheScreen();
    expect(coachDone()).toBe(false);
  });

  it('done on this device: no read, nothing shown', async () => {
    kv.set(COACH_DONE, true);
    await render(<FirstRunCoach />);
    expect(screen.queryByTestId('coach')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('"Skip tips" ends it at once, and it does not come back', async () => {
    const view = await render(<FirstRunCoach />);
    expect(screen.getByText('WELCOME · TIP 1 OF 4')).toBeOnTheScreen();
    await fireEvent.press(screen.getByTestId('coach.skip'));
    expect(screen.queryByTestId('coach')).toBeNull();
    view.unmount();
    await render(<FirstRunCoach />);
    expect(screen.queryByTestId('coach')).toBeNull();
  });

  it('shows only to an active member', async () => {
    useSessionStore.getState().setMember(member('onboarding'));
    await render(<FirstRunCoach />);
    expect(screen.queryByTestId('coach')).toBeNull();
  });

  it('is cleared on sign-out, so the next member on the device sees it', () => {
    kv.set(COACH_DONE, true);
    kv.clearForSignOut([]);
    expect(coachDone()).toBe(false);
  });
});
