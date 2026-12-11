import { fireEvent, render, screen } from '@testing-library/react-native';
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

beforeEach(() => {
  kv.remove(COACH_DONE);
  useSessionStore.getState().setMember(member('active'));
});
afterEach(() => useSessionStore.getState().clear());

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
