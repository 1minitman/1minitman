import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TOAST_SUCCESS_MS,
  TOAST_UNDO_MS,
  ToastProvider,
  useToast,
  type ToastOptions,
} from './toast';

const Trigger = ({ options }: { options: ToastOptions }) => {
  const toast = useToast();
  return (
    <button type="button" onClick={() => toast.show(options)}>
      Act
    </button>
  );
};
const show = (options: ToastOptions) => {
  render(
    <ToastProvider labels={{ region: 'Notifications', dismiss: 'Dismiss' }}>
      <Trigger options={options} />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Act' }));
};
const pass = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

describe('Toast', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('uses the durations of the spec: 6 s for success, 10 s with Undo', () => {
    expect(TOAST_SUCCESS_MS).toBe(6000);
    expect(TOAST_UNDO_MS).toBe(10_000);
  });

  it('announces a success politely and removes it after 6 seconds', () => {
    show({ message: 'Tag added to 2 members' });
    expect(screen.getByRole('status')).toHaveTextContent('Tag added to 2 members');
    pass(5999);
    expect(screen.getByText('Tag added to 2 members')).toBeVisible();
    pass(1);
    expect(screen.queryByText('Tag added to 2 members')).toBeNull();
  });

  it('keeps a toast with Undo for at least 10 seconds', () => {
    show({ message: 'Case R-20471 claimed', undo: { label: 'Undo', onUndo: vi.fn() } });
    pass(9999);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeVisible();
    pass(1);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('pauses on hover and on focus, and carries on with the time that was left', () => {
    show({ message: 'Case R-20471 claimed', undo: { label: 'Undo', onUndo: vi.fn() } });
    const toast = screen.getByText('Case R-20471 claimed').parentElement!;
    pass(9000);

    fireEvent.mouseEnter(toast);
    pass(60_000);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeVisible();
    fireEvent.mouseLeave(toast);

    act(() => screen.getByRole('button', { name: 'Undo' }).focus());
    pass(60_000);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeVisible();
    act(() => screen.getByRole('button', { name: 'Undo' }).blur());

    pass(999);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeVisible();
    pass(1);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('Undo runs the reversal once and closes the toast', () => {
    const onUndo = vi.fn();
    show({ message: 'Case R-20471 claimed', undo: { label: 'Undo', onUndo } });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onUndo).toHaveBeenCalledOnce();
    expect(screen.queryByText('Case R-20471 claimed')).toBeNull();
  });

  it('keeps an error until it is dismissed, in the assertive region', () => {
    show({ tone: 'error', message: 'Payment failed: card declined. Nothing was charged.' });
    expect(screen.getByRole('alert')).toHaveTextContent('Payment failed');
    pass(10 * 60_000);
    expect(screen.getByRole('alert')).toHaveTextContent('Payment failed');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByRole('alert')).toBeEmptyDOMElement();
  });

  it('refuses to work without its provider', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => render(<Trigger options={{ message: 'x' }} />)).toThrow(/ToastProvider/);
    error.mockRestore();
  });
});
