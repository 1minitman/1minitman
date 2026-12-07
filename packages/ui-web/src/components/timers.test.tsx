import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SlaTimer, slaStatus, type SlaState } from './sla-timer';

const due = new Date('2026-12-07T12:00:00Z');
const at = (iso: string) => new Date(iso);
const label = (state: SlaState, minutes: number) => `${state}:${minutes}`;

describe('slaStatus', () => {
  it.each([
    ['2026-12-07T06:48:00Z', 'on-track', 312],
    // The boundary: exactly two hours left is already "due soon"; one minute more is not.
    ['2026-12-07T09:59:00Z', 'on-track', 121],
    ['2026-12-07T10:00:00Z', 'due-soon', 120],
    ['2026-12-07T12:00:00Z', 'due-soon', 0],
    ['2026-12-07T12:00:01Z', 'overdue', 0],
    ['2026-12-07T12:25:00Z', 'overdue', 25],
  ])('at %s the state is %s with %i minutes', (now, state, minutes) => {
    expect(slaStatus(due, at(now))).toEqual({ state, minutes });
  });

  it('follows a different "due soon" window', () => {
    expect(slaStatus(due, at('2026-12-07T09:00:00Z'), 4 * 60 * 60 * 1000).state).toBe('due-soon');
  });
});

describe('SlaTimer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('always shows text, and re-reads the clock every 30 seconds', () => {
    let now = at('2026-12-07T09:59:40Z');
    render(<SlaTimer dueAt={due} formatLabel={label} now={() => now} />);
    expect(screen.getByText('on-track:120')).toBeVisible();

    now = at('2026-12-07T10:00:10Z');
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(screen.getByText('due-soon:119')).toBeVisible();
    expect(screen.getByText('due-soon:119').closest('[data-state]')).toHaveAttribute(
      'data-state',
      'due-soon',
    );
  });
});
