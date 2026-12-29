import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderWithQueries } from '../test-support/render';
import { Locked } from './locked';

// P-1252 (TRX-1026): X1, the lock page, in jsdom. Besides the pause and its countdown it shows
// the board's "You can reset your password now" and a button that opens the password reset (R1)
// with the e-mail typed at L1; it only moves to that step, so nothing is asked of the API.

const api = vi.hoisted(() => ({ GET: vi.fn(), POST: vi.fn() }));
vi.mock('../lib/api', () => ({
  api,
  healthQuery: { queryKey: ['system', 'health'], queryFn: () => new Promise(() => undefined) },
  installRequestGuard: vi.fn(),
}));

const UNTIL = () => new Date(Date.now() + 15 * 60_000).toISOString();

describe('Locked (X1)', () => {
  afterEach(() => {
    api.GET.mockReset();
    api.POST.mockReset();
  });

  it('shows the reset line, and its button opens the reset with the typed e-mail', async () => {
    const go = vi.fn();
    renderWithQueries(<Locked until={UNTIL()} email=" member@example.test " go={go} />);
    expect(screen.getByTestId('locked.resetNow')).toHaveTextContent(
      'You can reset your password now.',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Reset password' }));
    expect(go).toHaveBeenCalledWith({ kind: 'resetStart', email: 'member@example.test' });
    // The button only moves to the reset step: nothing is sent, the pause is not lifted here.
    expect(api.POST).not.toHaveBeenCalled();
  });

  it('with no e-mail, the reset opens empty; Back still returns to sign-in', async () => {
    const go = vi.fn();
    renderWithQueries(<Locked until={UNTIL()} go={go} />);
    await userEvent.click(screen.getByRole('button', { name: 'Reset password' }));
    expect(go).toHaveBeenLastCalledWith({ kind: 'resetStart', email: undefined });
    await userEvent.click(screen.getByRole('button', { name: 'Back to the start' }));
    expect(go).toHaveBeenLastCalledWith({ kind: 'signIn' });
  });
});
